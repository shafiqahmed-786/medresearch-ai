import React, { useState } from 'react';
import EvidenceBadge from '../ui/EvidenceBadge';
import SourceBadge from '../ui/SourceBadge';

const InsightCard = ({ insight }) => {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="insight-card">
      <div className="insight-header">
        <EvidenceBadge level={insight.evidenceStrength} />
        <SourceBadge source={insight.source} />
      </div>
      <p className="finding">{insight.finding}</p>
      <button onClick={() => setExpanded(!expanded)}>
        {expanded ? 'Show Less' : 'Show More'}
      </button>
      {expanded && (
        <div className="expanded-content">
          <p>{insight.expanded}</p>
          <div className="meta">
            <span>{insight.journal} ({insight.year})</span>
            <span>Citations: {insight.citationCount}</span>
          </div>
        </div>
      )}
    </div>
  );
};

export default InsightCard;