import React from 'react';

const ConditionOverview = ({ overview }) => {
  return (
    <div className="condition-overview">
      <h3>Condition Overview</h3>
      <p>{overview}</p>
    </div>
  );
};

export default ConditionOverview;