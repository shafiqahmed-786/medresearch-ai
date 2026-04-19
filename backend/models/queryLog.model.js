'use strict';

const mongoose = require('mongoose');

const queryLogSchema = new mongoose.Schema({
  sessionId: {
    type: String,
    required: true,
  },
  query: {
    type: String,
    required: true,
  },
  response: {
    type: mongoose.Schema.Types.Mixed,
    required: true,
  },
}, {
  timestamps: true,
});

module.exports = mongoose.model('QueryLog', queryLogSchema);