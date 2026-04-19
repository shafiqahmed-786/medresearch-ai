import React from 'react';

const SourcesDrawer = ({ sources, isOpen, onClose }) => {
  if (!isOpen) return null;

  return (
    <div className="sources-drawer">
      <button onClick={onClose}>Close</button>
      <h3>Sources</h3>
      {sources?.map(source => (
        <div key={source.citationIndex} className="source-item">
          <h4>{source.title}</h4>
          <p>{source.journal} ({source.year})</p>
          <a href={source.url} target="_blank" rel="noopener noreferrer">
            View Source
          </a>
        </div>
      ))}
    </div>
  );
};

export default SourcesDrawer;