import React, { useState } from 'react';
import { paginate } from '@shared/pagination.js';
import { filterJobs, untrackedJobs } from '@shared/discovery.js';
import Pagination from '../../components/ui/Pagination.jsx';

const fields = [['company', 'Company'], ['role', 'Role'], ['location', 'Location'], ['workArrangement', 'Work arrangement'], ['type', 'Job type']];
const emptyFilters = { company: '', role: '', location: '', workArrangement: '', type: '' };
const matchLabels = { perfect: 'Perfect match', great: 'Great match', good: 'Good match', none: 'No match' };

export default function Discover({ apps, jobs, preferences, demo, skippedJobIds, onSavePreferences, onSkip, onSave, onApply }) {
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState(emptyFilters);
  const [showSkipped, setShowSkipped] = useState(false);
  const [page, setPage] = useState(1);
  const [profile, setProfile] = useState({ careerLevel: '', location: '', workArrangement: '', ...preferences });
  const editPreference = (field, value) => setProfile(current => ({ ...current, [field]: value }));
  const activeFilters = Object.values(filters).filter(Boolean).length;
  const availableJobs = untrackedJobs(jobs, apps);
  const skippedCount = availableJobs.filter(job => skippedJobIds.includes(job.id)).length;
  const filtered = filterJobs(availableJobs, query, filters, skippedJobIds, showSkipped);
  const result = paginate(filtered, page);
  return <section aria-label="Discover opportunities">
    {!demo && <p className="jh-feed-caption">Listings from <a className="jh-link" href="https://github.com/SimplifyJobs/New-Grad-Positions" target="_blank" rel="noopener noreferrer">SimplifyJobs New Grad</a>
      {' and '}<a className="jh-link" href="https://github.com/SimplifyJobs/Summer2027-Internships" target="_blank" rel="noopener noreferrer">Pitt CSC Internships</a>.</p>}
    <details className="jh-discover-filters">
      <summary>Preferences</summary>
      <form className="jh-discover-filter-fields" onSubmit={async event => {
        event.preventDefault();
        if (await onSavePreferences(profile)) setPage(1);
      }}>
        <label className="jh-field">Career level<select value={profile.careerLevel} onChange={event => editPreference('careerLevel', event.target.value)}>
          <option value="">Any</option>{['Intern', 'New Grad', 'Experienced'].map(value => <option key={value}>{value}</option>)}
        </select></label>
        <label className="jh-field">Preferred location<input value={profile.location} maxLength={200} onChange={event => editPreference('location', event.target.value)} /></label>
        <label className="jh-field">Preferred work arrangement<select value={profile.workArrangement} onChange={event => editPreference('workArrangement', event.target.value)}>
          <option value="">Any</option>{['Remote', 'Hybrid', 'In person'].map(value => <option key={value}>{value}</option>)}
        </select></label>
        <button type="submit" className="jh-btn">Save preferences</button>
      </form>
    </details>
    <div className="jh-searchbar"><label className="jh-field">Search roles<input type="search" value={query} placeholder="e.g. Remote intern" onChange={e => { setQuery(e.target.value); setPage(1); }} /></label>{(query || activeFilters > 0) && <button className="jh-btn jh-btn-quiet" onClick={() => { setQuery(''); setFilters(emptyFilters); setPage(1); }}>Clear filters</button>}</div>
    <details className="jh-discover-filters"><summary>Filters{activeFilters > 0 && ` (${activeFilters})`}</summary><div className="jh-discover-filter-fields">{fields.map(([field, label]) => {
      const options = [...new Set([filters[field], ...availableJobs.map(job => job[field])])].filter(Boolean).sort();
      return <label key={field} className="jh-field">{label}<select value={filters[field]} onChange={event => { setFilters(current => ({ ...current, [field]: event.target.value })); setPage(1); }}><option value="">All</option>{options.map(value => <option key={value} value={value}>{value}</option>)}</select></label>;
    })}</div></details>
    <div className="jh-filterbar" aria-label="Discover views"><button aria-pressed={!showSkipped} onClick={() => { setShowSkipped(false); setPage(1); }}>Browse</button><button aria-pressed={showSkipped} onClick={() => { setShowSkipped(true); setPage(1); }}>Skipped ({skippedCount})</button></div>
    <div className="jh-column-head jh-discover-columns" aria-hidden="true"><span>Position</span><span>Location & work arrangement</span><span>Actions</span></div>
    <div className="jh-position-list">{result.items.map(job =>
      <article key={job.id} className="jh-position-row jh-discover-columns" data-match={job.preferenceMatch ?? undefined} aria-label={`${job.company} ${job.role}`}>
        <div className="jh-position-cell">
          <div className="jh-companyline">
            <strong>{job.company}</strong>
            {job.preferenceMatch && <span className="jh-match">{matchLabels[job.preferenceMatch]}</span>}
          </div>
          <span>{job.role}</span>
        </div>
        <div className="jh-info-cell"><span><strong>Location:</strong> {job.location}</span><span><strong>Work arrangement:</strong> {job.workArrangement}</span><span className="jh-muted">{job.type}</span></div>
        <div className="jh-position-actions">{showSkipped ? <button className="jh-btn" onClick={() => onSkip(job, false)} aria-label={`Restore ${job.company} ${job.role}`}>Restore</button> : <><button className="jh-btn jh-btn-quiet" onClick={() => onSave(job)}>Save to tracker</button><a className="jh-btn jh-btn-main" href={job.applyUrl} target="_blank" rel="noopener noreferrer" onClick={event => onApply(event, job)} aria-label={`Apply to ${job.company} ${job.role}`}>Apply ↗</a><button className="jh-btn jh-btn-quiet" onClick={() => onSkip(job, true)} aria-label={`Skip ${job.company} ${job.role}`}>Skip</button></>}</div>
      </article>
    )}{!result.total && <p className="jh-empty">{showSkipped ? skippedCount ? 'No matching skipped roles.' : 'No skipped roles.' : 'No matching roles.'}</p>}</div>
    <Pagination label="Discover" result={result} onPage={setPage} />
  </section>;
}
