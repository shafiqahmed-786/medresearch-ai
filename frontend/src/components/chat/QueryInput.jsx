import React, { useState } from 'react';

const QueryInput = ({ onSendMessage, disabled }) => {
  const [query, setQuery] = useState('');

  const handleSubmit = (e) => {
    e.preventDefault();
    if (query.trim() && !disabled) {
      onSendMessage(query.trim());
      setQuery('');
    }
  };

  return (
    <form onSubmit={handleSubmit} className="query-input">
      <input
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Ask about medical research..."
        disabled={disabled}
      />
      <button type="submit" disabled={disabled || !query.trim()}>
        Send
      </button>
    </form>
  );
};

export default QueryInput;