import React from 'react';

const ModeToggle = ({ mode, onToggle }) => {
  return (
    <button
      onClick={onToggle}
      className="mode-toggle"
    >
      {mode === 'research' ? 'Research Mode' : 'Patient Mode'}
    </button>
  );
};

export default ModeToggle;