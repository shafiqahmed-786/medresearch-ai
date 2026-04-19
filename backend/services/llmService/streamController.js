'use strict';

/**
 * streamController.js
 *
 * Manages the Server-Sent Events (SSE) lifecycle for streaming LLM responses.
 *
 * SSE event types emitted:
 *   token    — One or more LLM output tokens (progressive rendering)
 *   metadata — Sources, evidence distribution, trial data, conflict flags
 *              (emitted once when generation completes)
 *   error    — Typed error payload (client can show a specific message)
 *   done     — Signal that the stream is closed
 *
 * Client disconnect handling:
 *   When the browser closes the connection, the 'close' event fires on req.
 *   We set an AbortController signal that is passed to the Ollama stream
 *   generator.  This stops inference mid-generation, freeing the GPU.
 *
 * Buffering strategy:
 *   We buffer tokens into ~40-character chunks before sending.  This reduces
 *   HTTP overhead (fewer SSE frames) without meaningful display lag.
 *   On flush, the accumulated buffer is sent as one `token` event.
 */

const { createChildLogger } = require('../../config/logger');

const logger = createChildLogger('streamController');

const TOKEN_BUFFER_SIZE = 40;  // chars to accumulate before flushing

// ---------------------------------------------------------------------------
// SSE frame builder
// ---------------------------------------------------------------------------

/**
 * Formats a value as an SSE data frame.
 * @param {string} eventType
 * @param {any}    payload
 * @returns {string}
 */
const sseFrame = (eventType, payload) =>
  `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;

// ---------------------------------------------------------------------------
// Stream controller factory
// ---------------------------------------------------------------------------

/**
 * Creates a stream controller bound to an Express response object.
 *
 * @param {import('express').Response} res
 * @param {import('express').Request}  req
 * @param {string}                     [requestId]
 * @returns {{
 *   write: (token: string) => void,
 *   sendMetadata: (meta: object) => void,
 *   error: (err: Error) => void,
 *   end: () => void,
 *   signal: AbortSignal
 * }}
 */
const createStreamController = (res, req, requestId) => {
  const controller = new AbortController();
  let   tokenBuffer = '';
  let   tokenCount  = 0;
  let   ended       = false;

  // Detect client disconnect and abort inference
  req.on('close', () => {
    if (!ended) {
      logger.info({ requestId, tokenCount }, 'Client disconnected — aborting stream');
      controller.abort();
      ended = true;
    }
  });

  /**
   * Flushes the token buffer to the SSE connection.
   */
  const flushBuffer = () => {
    if (tokenBuffer.length === 0 || ended) return;
    try {
      res.write(sseFrame('token', { text: tokenBuffer }));
      tokenBuffer = '';
    } catch (err) {
      logger.warn({ message: err.message, requestId }, 'SSE write failed — client likely disconnected');
      controller.abort();
      ended = true;
    }
  };

  return {
    /**
     * Accumulates a token into the buffer and flushes when the buffer
     * reaches TOKEN_BUFFER_SIZE characters.
     * @param {string} token
     */
    write(token) {
      if (ended) return;
      tokenBuffer += token;
      tokenCount++;
      if (tokenBuffer.length >= TOKEN_BUFFER_SIZE) {
        flushBuffer();
      }
    },

    /**
     * Sends the metadata frame containing sources, conflict flags, etc.
     * Called once after generation completes.
     * @param {object} meta
     */
    sendMetadata(meta) {
      if (ended) return;
      flushBuffer(); // Flush any remaining tokens first
      try {
        res.write(sseFrame('metadata', meta));
      } catch (err) {
        logger.warn({ message: err.message, requestId }, 'SSE metadata write failed');
      }
    },

    /**
     * Emits an error event and closes the stream.
     * @param {Error} err
     */
    error(err) {
      if (ended) return;
      flushBuffer();
      try {
        res.write(sseFrame('error', {
          code:    err?.code ?? 'GENERATION_ERROR',
          message: err?.message ?? 'Generation failed',
        }));
        res.write(sseFrame('done', {}));
        res.end();
      } catch { /* connection already gone */ }
      ended = true;
      logger.error({ message: err?.message, requestId }, 'Stream controller: error emitted');
    },

    /**
     * Flushes the buffer, emits `done`, and ends the response.
     */
    end() {
      if (ended) return;
      flushBuffer();
      try {
        res.write(sseFrame('done', { totalTokens: tokenCount }));
        res.end();
      } catch { /* connection already gone */ }
      ended = true;
      logger.info({ totalTokens: tokenCount, requestId }, 'Stream complete');
    },

    /** AbortSignal passed to the Ollama stream generator. */
    signal: controller.signal,
  };
};

module.exports = { createStreamController, sseFrame };