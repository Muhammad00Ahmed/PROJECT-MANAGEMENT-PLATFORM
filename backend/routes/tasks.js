const express = require('express');
const Task = require('../models/Task');
const Project = require('../models/Project');
const { authenticate, authorize } = require('../middleware/auth');
const { validateTask } = require('../middleware/validation');
const { io } = require('../server');

const router = express.Router();

// Get all tasks with filters
router.get('/', authenticate, async (req, res) => {
  try {
    const {
      page = 1,
      limit = 50,
      projectId,
      assignee,
      status,
      priority,
      dueDate,
      search,
      sortBy = 'createdAt',
      order = 'desc'
    } = req.query;
    
    const query = { deletedAt: null };
    
    // Filter by project
    if (projectId) {
      query.project = projectId;
    }
    
    // Filter by assignee
    if (assignee) {
      query.assignees = assignee;
    }
    
    // Filter by status
    if (status) {
      query.status = status;
    }
    
    // Filter by priority
    if (priority) {
      query.priority = priority;
    }
    
    // Filter by due date
    if (dueDate) {
      const date = new Date(dueDate);
      query.dueDate = {
        $gte: new Date(date.setHours(0, 0, 0, 0)),
        $lte: new Date(date.setHours(23, 59, 59, 999))
      };
    }
    
    // Search
    if (search) {
      query.$or = [
        { title: { $regex: search, $options: 'i' } },
        { description: { $regex: search, $options: 'i' } }
      ];
    }
    
    // Check user has access to projects
    const userProjects = await Project.find({
      $or: [
        { owner: req.user.id },
        { 'members.user': req.user.id }
      ]
    }).select('_id');
    
    query.project = { $in: userProjects.map(p => p._id) };
    
    const tasks = await Task.find(query)
      .populate('project', 'name')
      .populate('assignees', 'firstName lastName email avatar')
      .populate('createdBy', 'firstName lastName')
      .limit(limit * 1)
      .skip((page - 1) * limit)
      .sort({ [sortBy]: order === 'desc' ? -1 : 1 })
      .exec();
    
    const count = await Task.countDocuments(query);
    
    res.json({
      success: true,
      data: tasks,
      totalPages: Math.ceil(count / limit),
      currentPage: page,
      total: count
    });
  } catch (error) {
    console.error('Error fetching tasks:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching tasks'
    });
  }
});

// Get single task
router.get('/:id', authenticate, async (req, res) => {
  try {
    const task = await Task.findById(req.params.id)
      .populate('project', 'name')
      .populate('assignees', 'firstName lastName email avatar')
      .populate('createdBy', 'firstName lastName')
      .populate('comments.user', 'firstName lastName avatar')
      .populate('attachments.uploadedBy', 'firstName lastName')
      .populate('subtasks.assignee', 'firstName lastName')
      .exec();
    
    if (!task) {
      return res.status(404).json({
        success: false,
        message: 'Task not found'
      });
    }
    
    // Check user has access
    const project = await Project.findById(task.project);
    if (!hasProjectAccess(req.user, project)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }
    
    res.json({
      success: true,
      data: task
    });
  } catch (error) {
    console.error('Error fetching task:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching task'
    });
  }
});

// Create task
router.post('/', authenticate, validateTask, async (req, res) => {
  try {
    const {
      title,
      description,
      project,
      assignees,
      status,
      priority,
      dueDate,
      estimatedHours,
      tags,
      customFields,
      dependencies
    } = req.body;
    
    // Check project access
    const projectDoc = await Project.findById(project);
    if (!projectDoc) {
      return res.status(404).json({
        success: false,
        message: 'Project not found'
      });
    }
    
    if (!hasProjectAccess(req.user, projectDoc)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }
    
    // Generate task number
    const taskCount = await Task.countDocuments({ project });
    const taskNumber = `${projectDoc.key}-${taskCount + 1}`;
    
    const task = await Task.create({
      taskNumber,
      title,
      description,
      project,
      assignees: assignees || [],
      status: status || 'todo',
      priority: priority || 'medium',
      dueDate,
      estimatedHours,
      tags: tags || [],
      customFields: customFields || {},
      dependencies: dependencies || [],
      createdBy: req.user.id
    });
    
    await task.populate('assignees', 'firstName lastName email');
    
    // Emit real-time update
    io.to(`project:${project}`).emit('task:created', task);
    
    // Send notifications to assignees
    if (assignees && assignees.length > 0) {
      await sendTaskNotifications(assignees, 'assigned', task);
    }
    
    res.status(201).json({
      success: true,
      data: task,
      message: 'Task created successfully'
    });
  } catch (error) {
    console.error('Error creating task:', error);
    res.status(500).json({
      success: false,
      message: 'Error creating task'
    });
  }
});

// Update task
router.put('/:id', authenticate, async (req, res) => {
  try {
    const task = await Task.findById(req.params.id);
    
    if (!task) {
      return res.status(404).json({
        success: false,
        message: 'Task not found'
      });
    }
    
    // Check project access
    const project = await Project.findById(task.project);
    if (!hasProjectAccess(req.user, project)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }
    
    const {
      title,
      description,
      assignees,
      status,
      priority,
      dueDate,
      estimatedHours,
      actualHours,
      tags,
      customFields
    } = req.body;
    
    // Track changes for activity log
    const changes = [];
    
    if (title && title !== task.title) {
      changes.push({ field: 'title', oldValue: task.title, newValue: title });
      task.title = title;
    }
    
    if (description !== undefined && description !== task.description) {
      changes.push({ field: 'description', oldValue: task.description, newValue: description });
      task.description = description;
    }
    
    if (status && status !== task.status) {
      changes.push({ field: 'status', oldValue: task.status, newValue: status });
      task.status = status;
      
      // Update completion date if status is done
      if (status === 'done' && !task.completedAt) {
        task.completedAt = new Date();
      }
    }
    
    if (priority && priority !== task.priority) {
      changes.push({ field: 'priority', oldValue: task.priority, newValue: priority });
      task.priority = priority;
    }
    
    if (assignees) {
      const oldAssignees = task.assignees.map(a => a.toString());
      const newAssignees = assignees;
      
      if (JSON.stringify(oldAssignees) !== JSON.stringify(newAssignees)) {
        changes.push({ field: 'assignees', oldValue: oldAssignees, newValue: newAssignees });
        task.assignees = newAssignees;
        
        // Notify new assignees
        const addedAssignees = newAssignees.filter(a => !oldAssignees.includes(a));
        if (addedAssignees.length > 0) {
          await sendTaskNotifications(addedAssignees, 'assigned', task);
        }
      }
    }
    
    if (dueDate !== undefined) {
      changes.push({ field: 'dueDate', oldValue: task.dueDate, newValue: dueDate });
      task.dueDate = dueDate;
    }
    
    if (estimatedHours !== undefined) {
      task.estimatedHours = estimatedHours;
    }
    
    if (actualHours !== undefined) {
      task.actualHours = actualHours;
    }
    
    if (tags) {
      task.tags = tags;
    }
    
    if (customFields) {
      task.customFields = { ...task.customFields, ...customFields };
    }
    
    // Add activity log
    if (changes.length > 0) {
      task.activity.push({
        user: req.user.id,
        action: 'updated',
        changes,
        timestamp: new Date()
      });
    }
    
    task.updatedBy = req.user.id;
    await task.save();
    
    await task.populate('assignees', 'firstName lastName email avatar');
    
    // Emit real-time update
    io.to(`project:${task.project}`).emit('task:updated', task);
    
    res.json({
      success: true,
      data: task,
      message: 'Task updated successfully'
    });
  } catch (error) {
    console.error('Error updating task:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating task'
    });
  }
});

// Add comment to task
router.post('/:id/comments', authenticate, async (req, res) => {
  try {
    const { text, mentions } = req.body;
    
    const task = await Task.findById(req.params.id);
    
    if (!task) {
      return res.status(404).json({
        success: false,
        message: 'Task not found'
      });
    }
    
    // Check project access
    const project = await Project.findById(task.project);
    if (!hasProjectAccess(req.user, project)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }
    
    const comment = {
      user: req.user.id,
      text,
      mentions: mentions || [],
      createdAt: new Date()
    };
    
    task.comments.push(comment);
    await task.save();
    
    await task.populate('comments.user', 'firstName lastName avatar');
    
    // Emit real-time update
    io.to(`project:${task.project}`).emit('task:comment', {
      taskId: task._id,
      comment: task.comments[task.comments.length - 1]
    });
    
    // Notify mentioned users
    if (mentions && mentions.length > 0) {
      await sendTaskNotifications(mentions, 'mentioned', task);
    }
    
    res.status(201).json({
      success: true,
      data: task.comments[task.comments.length - 1],
      message: 'Comment added successfully'
    });
  } catch (error) {
    console.error('Error adding comment:', error);
    res.status(500).json({
      success: false,
      message: 'Error adding comment'
    });
  }
});

// Add subtask
router.post('/:id/subtasks', authenticate, async (req, res) => {
  try {
    const { title, assignee, dueDate } = req.body;
    
    const task = await Task.findById(req.params.id);
    
    if (!task) {
      return res.status(404).json({
        success: false,
        message: 'Task not found'
      });
    }
    
    const subtask = {
      title,
      assignee,
      dueDate,
      completed: false,
      createdAt: new Date()
    };
    
    task.subtasks.push(subtask);
    await task.save();
    
    // Emit real-time update
    io.to(`project:${task.project}`).emit('task:subtask', {
      taskId: task._id,
      subtask: task.subtasks[task.subtasks.length - 1]
    });
    
    res.status(201).json({
      success: true,
      data: task.subtasks[task.subtasks.length - 1],
      message: 'Subtask added successfully'
    });
  } catch (error) {
    console.error('Error adding subtask:', error);
    res.status(500).json({
      success: false,
      message: 'Error adding subtask'
    });
  }
});

// Delete task (soft delete)
router.delete('/:id', authenticate, async (req, res) => {
  try {
    const task = await Task.findById(req.params.id);
    
    if (!task) {
      return res.status(404).json({
        success: false,
        message: 'Task not found'
      });
    }
    
    // Check project access
    const project = await Project.findById(task.project);
    if (!hasProjectAccess(req.user, project, 'admin')) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }
    
    task.deletedAt = new Date();
    task.deletedBy = req.user.id;
    await task.save();
    
    // Emit real-time update
    io.to(`project:${task.project}`).emit('task:deleted', { taskId: task._id });
    
    res.json({
      success: true,
      message: 'Task deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting task:', error);
    res.status(500).json({
      success: false,
      message: 'Error deleting task'
    });
  }
});

// Helper functions
function hasProjectAccess(user, project, requiredRole = 'member') {
  if (project.owner.toString() === user.id) {
    return true;
  }
  
  const member = project.members.find(m => m.user.toString() === user.id);
  
  if (!member) {
    return false;
  }
  
  const roleHierarchy = ['member', 'admin', 'owner'];
  const userRoleIndex = roleHierarchy.indexOf(member.role);
  const requiredRoleIndex = roleHierarchy.indexOf(requiredRole);
  
  return userRoleIndex >= requiredRoleIndex;
}

async function sendTaskNotifications(userIds, type, task) {
  const Notification = require('../models/Notification');
  
  const notifications = userIds.map(userId => ({
    user: userId,
    type: `task_${type}`,
    title: `Task ${type}`,
    message: `You have been ${type} to task: ${task.title}`,
    link: `/tasks/${task._id}`,
    read: false
  }));
  
  await Notification.insertMany(notifications);
  
  // Emit real-time notifications
  userIds.forEach(userId => {
    io.to(`user:${userId}`).emit('notification', notifications.find(n => n.user === userId));
  });
}

module.exports = router;