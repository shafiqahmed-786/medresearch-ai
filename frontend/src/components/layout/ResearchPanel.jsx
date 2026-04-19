import React from 'react';
import ConditionOverview from '../research/ConditionOverview';
import InsightCard from '../research/InsightCard';
import TrialCard from '../research/TrialCard';
import WhyThisMatters from '../research/WhyThisMatters';

const ResearchPanel = ({ data }) => {
  if (!data) return null;

  return (
    <div className="research-panel">
      <ConditionOverview overview={data.conditionOverview} />
      <div className="insights">
        {data.researchInsights?.map(insight => (
          <InsightCard key={insight.id} insight={insight} />
        ))}
      </div>
      <div className="trials">
        {data.clinicalTrials?.map(trial => (
          <TrialCard key={trial.id} trial={trial} />
        ))}
      </div>
      <WhyThisMatters data={data.whyThisMatters} />
    </div>
  );
};

export default ResearchPanel;