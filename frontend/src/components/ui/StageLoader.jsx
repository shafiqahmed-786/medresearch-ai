import React from 'react';

const StageLoader = ({ stage, progress }) => {
  return (
    <div className="stage-loader">
      <div className="stage-text">{stage}</div>
      <div className="progress-bar">
        <div
          className="progress-fill"
          style={{ width: `${progress}%` }}
        ></div>
      </div>
    </div>
  );
};

export default StageLoader;