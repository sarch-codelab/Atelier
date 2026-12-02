import { useState, type ReactNode } from 'react';
import { Mixer } from './Mixer';
import { Properties } from './Properties';
import { Rundown } from './Rundown';
import { AdsPanel } from './AdsPanel';

type Tab = 'mixer' | 'props' | 'rundown' | 'ads';

const stroke = {
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

const IconProps = () => (
  <svg {...stroke} aria-hidden="true">
    <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
    <circle cx="6" cy="4" r="1.5" fill="currentColor" stroke="none" />
    <circle cx="10.5" cy="8" r="1.5" fill="currentColor" stroke="none" />
    <circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none" />
  </svg>
);

const IconMixer = () => (
  <svg {...stroke} aria-hidden="true">
    <path d="M4 2.5v11M8 2.5v11M12 2.5v11" />
    <rect x="2.4" y="5" width="3.2" height="2.4" rx="0.7" fill="currentColor" stroke="none" />
    <rect x="7.2" y="9" width="3.2" height="2.4" rx="0.7" fill="currentColor" stroke="none" />
    <rect x="10.4" y="3.5" width="3.2" height="2.4" rx="0.7" fill="currentColor" stroke="none" />
  </svg>
);

const IconRundown = () => (
  <svg {...stroke} aria-hidden="true">
    <path d="M5.5 4h8M5.5 8h8M5.5 12h5" />
    <path d="M2.6 4h.01M2.6 8h.01M2.6 12h.01" strokeWidth="2" />
  </svg>
);

const IconAds = () => (
  <svg {...stroke} aria-hidden="true">
    <path d="M2.5 6.5v3l2.5.5 1.5 3 2 .2-1.3-3.2 4.8 2.4V3.1L6.5 6.5z" />
    <path d="M13.2 6a2.4 2.4 0 0 1 0 4" />
  </svg>
);

const TABS: { id: Tab; label: string; icon: ReactNode }[] = [
  { id: 'props', label: 'Propiedades', icon: <IconProps /> },
  { id: 'mixer', label: 'Mezclador', icon: <IconMixer /> },
  { id: 'rundown', label: 'Parrilla', icon: <IconRundown /> },
  { id: 'ads', label: 'Anuncios', icon: <IconAds /> },
];

export function RightPanel() {
  const [tab, setTab] = useState<Tab>('props');
  return (
    <div className="panel right-panel">
      <div className="tabs">
        {TABS.map((item) => (
          <button
            key={item.id}
            className={`tab ${tab === item.id ? 'is-active' : ''}`}
            onClick={() => setTab(item.id)}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}
      </div>
      <div className="tab-body">
        {tab === 'props' && <Properties />}
        {tab === 'mixer' && <Mixer />}
        {tab === 'rundown' && <Rundown />}
        {tab === 'ads' && <AdsPanel />}
      </div>
    </div>
  );
}
