import React from 'react';

const ExportButton = ({ onExport, disabled }) => {
  return (
    <button
      onClick={onExport}
      disabled={disabled}
      className="export-button"
    >
      Export PDF
    </button>
  );
};

export default ExportButton;