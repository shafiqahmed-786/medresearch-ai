'use strict';

require('dotenv').config();

module.exports = {
  PORT: process.env.PORT || 4000,
  MONGO_URI: process.env.MONGO_URI || 'mongodb://localhost:27017/medresearch-ai',
  NODE_ENV: process.env.NODE_ENV || 'development',
};