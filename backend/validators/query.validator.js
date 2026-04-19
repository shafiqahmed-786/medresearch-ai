'use strict';

const Joi = require('joi');

/**
 * Schema for POST /api/query and POST /api/query/stream.
 *
 * Rules:
 *   query     — Required. 2–1000 chars. Trimmed. No leading/trailing whitespace.
 *   sessionId — Optional. UUIDv4. Generated server-side if absent.
 *   mode      — Optional. 'research' | 'patient'. Defaults to 'research'.
 *   profile   — Optional. One-time demographic hints.
 *     .age      — Integer 0–120.
 *     .location — Object with optional city, state, country strings.
 *     .role     — 'patient' | 'caregiver' | 'clinician' | 'researcher'.
 *
 * Unknown fields are stripped (allowUnknown: false enforced via options).
 */
const querySchema = Joi.object({
  query: Joi.string()
    .min(2)
    .max(1000)
    .trim()
    .required()
    .messages({
      'string.empty': 'query is required',
      'string.min':   'query must be at least 2 characters',
      'string.max':   'query must not exceed 1000 characters',
      'any.required': 'query is required',
    }),

  sessionId: Joi.string()
    .guid({ version: 'uuidv4' })
    .optional()
    .messages({
      'string.guid': 'sessionId must be a valid UUIDv4',
    }),

  mode: Joi.string()
    .valid('research', 'patient')
    .default('research')
    .messages({
      'any.only': 'mode must be "research" or "patient"',
    }),

  profile: Joi.object({
    age: Joi.number().integer().min(0).max(120).optional(),
    location: Joi.object({
      city:    Joi.string().max(100).optional(),
      state:   Joi.string().max(100).optional(),
      country: Joi.string().max(100).optional(),
    }).optional(),
    role: Joi.string()
      .valid('patient', 'caregiver', 'clinician', 'researcher')
      .optional(),
    maxTrialDistance: Joi.number().integer().min(1).max(500).default(100),
  }).optional(),
});

module.exports = { querySchema };