import React, { useRef } from 'react';

export default function DemoReset({ disabled, onReset }) {
  const dialog = useRef(null);

  return <>
    <button type="button" className="jh-header-icon" aria-label="Reset demo" title="Reset demo"
      disabled={disabled} onClick={() => dialog.current.showModal()}>
      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 4v5h5M3.5 9a8.5 8.5 0 1 1 .8 7" />
      </svg>
    </button>
    <dialog ref={dialog} className="jh-dialog" aria-labelledby="reset-demo-title" aria-describedby="reset-demo-description">
      <h2 id="reset-demo-title">Reset demo?</h2>
      <p id="reset-demo-description">This replaces your changes with the original sample data.</p>
      <div className="jh-review-actions">
        <button type="button" className="jh-btn" onClick={() => dialog.current.close()}>Cancel</button>
        <button type="button" className="jh-btn jh-btn-main" onClick={() => {
          dialog.current.close();
          onReset();
        }}>Reset demo</button>
      </div>
    </dialog>
  </>;
}
