'use strict';

const mongoose = require('mongoose');

const sessionSchema = new mongoose.Schema({
  sessionId: {
    type: String,
    required: true,
    unique: true,
  },
  diseases: [{
    type: String,
  }],
  drugs: [{
    type: String,
  }],
  context: {
    type: String,
  },
  mode: {
    type: String,
    enum: ['research', 'patient'],
    default: 'research',
  },
}, {
  timestamps: true,
});

module.exports = mongoose.model('Session', sessionSchema);