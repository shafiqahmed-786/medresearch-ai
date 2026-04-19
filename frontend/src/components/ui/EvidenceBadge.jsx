import React from 'react';

const EvidenceBadge = ({ level }) => {
  const getColor = (level) => {
    switch (level) {
      case 'Strong': return '#22c55e';
      case 'Moderate': return '#f59e0b';
      case 'Weak': return '#f43f5e';
      default: return '#7b9ab5';
    }
  };

  return (
    <span
      className="evidence-badge"
      style={{ color: getColor(level) }}
    >
      {level}
    </span>
  );
};

export default EvidenceBadge;