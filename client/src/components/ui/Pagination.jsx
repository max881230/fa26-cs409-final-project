import React from 'react';

export default function Pagination({ result, onPage, label }) {
  const { start, end, total, page, totalPages } = result;
  const visiblePages = [...new Set([1, page - 1, page, page + 1, totalPages])]
    .filter(number => number >= 1 && number <= totalPages);

  return <nav className="jh-pagination" aria-label={`${label} pagination`}>
    <span aria-live="polite">{start}–{end} of {total}</span>
    {totalPages > 1 && <div>
      <button className="jh-btn jh-btn-quiet" disabled={page === 1} onClick={() => onPage(page - 1)}>Previous</button>
      <div className="jh-page-window">
        {visiblePages.map((number, index) => <React.Fragment key={number}>
          {index > 0 && number - visiblePages[index - 1] > 1 && <span aria-hidden="true">…</span>}
          <button className="jh-page-number" aria-label={`${label} page ${number}`} aria-current={number === page ? 'page' : undefined} onClick={() => onPage(number)}>{number}</button>
        </React.Fragment>)}
      </div>
      <span className="jh-page-status">Page {page} of {totalPages}</span>
      <button className="jh-btn jh-btn-quiet" disabled={page === totalPages} onClick={() => onPage(page + 1)}>Next</button>
    </div>}
  </nav>;
}
