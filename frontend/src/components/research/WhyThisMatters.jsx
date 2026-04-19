import React from 'react';

const WhyThisMatters = ({ data }) => {
  if (!data) return null;

  return (
    <div className="why-this-matters">
      <h3>Why This Matters</h3>
      <div className="takeaway">
        <p>{data.practicalTakeaway}</p>
      </div>
      {data.caveat && (
        <div className="caveat">
          <p><strong>Caveat:</strong> {data.caveat}</p>
        </div>
      )}
      <div className={`risk-level ${data.riskLevel}`}>
        Risk Level: {data.riskLevel}
      </div>
    </div>
  );
};

export default WhyThisMatters;