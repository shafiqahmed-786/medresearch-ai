import React from 'react';

const TrialCard = ({ trial }) => {
  return (
    <div className="trial-card">
      <h4>{trial.title}</h4>
      <div className="trial-meta">
        <span className="phase">{trial.phase}</span>
        <span className="status">{trial.status}</span>
      </div>
      <p className="locations">{trial.locations?.join(', ')}</p>
      <p className="eligibility">{trial.eligibility}</p>
      <div className="match-score">Match: {(trial.matchScore * 100).toFixed(0)}%</div>
    </div>
  );
};

export default TrialCard;