import { useState } from 'react';
import { Mixer } from './Mixer';
import { Properties } from './Properties';
import { Rundown } from './Rundown';
import { AdsPanel } from './AdsPanel';

type Tab = 'mixer' | 'props' | 'rundown' | 'ads';

const TABS: { id: Tab; label: string }[] = [
  { id: 'props', label: 'Propiedades' },
  { id: 'mixer', label: 'Mezclador' },
  { id: 'rundown', label: 'Parrilla' },
  { id: 'ads', label: 'Anuncios' },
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
            {item.label}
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
