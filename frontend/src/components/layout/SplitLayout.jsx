import React from 'react';

const SplitLayout = ({ left, right }) => {
  return (
    <div className="split-layout">
      <div className="left-panel">
        {left}
      </div>
      <div className="right-panel">
        {right}
      </div>
    </div>
  );
};

export default SplitLayout;