import { useCallback, useMemo, useRef, useState } from 'react';
import { geoNaturalEarth1, geoPath } from 'd3-geo';
import { feature } from 'topojson-client';
import world from 'world-atlas/countries-110m.json';
import countryList from 'world-countries';

const numericToCountry = new Map(countryList.filter((c) => c.ccn3).map((c) => [c.ccn3, { iso: c.cca3, name: c.name.common }]));
const aliases = new Map([
  ['United States of America', { iso: 'USA', name: 'United States' }],
  ['Dem. Rep. Congo', { iso: 'COD', name: 'Democratic Republic of the Congo' }],
  ['Congo', { iso: 'COG', name: 'Republic of the Congo' }],
  ['Russia', { iso: 'RUS', name: 'Russia' }],
  ['South Korea', { iso: 'KOR', name: 'Republic of Korea' }],
  ['North Korea', { iso: 'PRK', name: 'North Korea' }],
  ['Iran', { iso: 'IRN', name: 'Iran' }],
  ['Syria', { iso: 'SYR', name: 'Syria' }],
  ['Laos', { iso: 'LAO', name: 'Laos' }],
  ['Vietnam', { iso: 'VNM', name: 'Vietnam' }],
  ['Venezuela', { iso: 'VEN', name: 'Venezuela' }],
  ['Bolivia', { iso: 'BOL', name: 'Bolivia' }],
  ['Tanzania', { iso: 'TZA', name: 'Tanzania' }],
]);

function normalizeCountry(geo) {
  const byId = numericToCountry.get(String(geo.id).padStart(3, '0'));
  const byName = aliases.get(geo.properties.name);
  return byId || byName || { iso: String(geo.id), name: geo.properties.name };
}

export function WorldMap({ portfolio, setPortfolio, opposition = [], setOpposition, onSelectionAction, onUndo, canUndo }) {
  const [tooltip, setTooltip] = useState(null);
  const tooltipFrame = useRef(0);
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
  const [keyboardRole, setKeyboardRole] = useState('portfolio');
  const mapGroupRef = useRef(null);
  const dragRef = useRef({ active: false, pointerId: null, startX: 0, startY: 0, originX: 0, originY: 0, moved: false });
  const countries = useMemo(() => {
    const fc = feature(world, world.objects.countries);
    const projection = geoNaturalEarth1().fitSize([980, 520], fc);
    const path = geoPath(projection);
    return fc.features.map((geo) => ({ ...normalizeCountry(geo), d: path(geo) })).filter((c) => c.d && c.iso !== '010');
  }, []);
  const oppositionIso = new Set(opposition.map((c) => c.iso));
  const portfolioText = portfolio.trim().toLowerCase();
  const applyTransform = useCallback((nextView) => {
    mapGroupRef.current?.setAttribute('transform', `translate(${nextView.x} ${nextView.y}) scale(${nextView.scale})`);
  }, []);
  const toggle = (country, role = 'portfolio') => {
    if (dragRef.current.moved) return;
    const entry = { iso: country.iso, iso3: country.iso, name: country.name };
    if (role === 'opposition' && setOpposition) {
      const exists = oppositionIso.has(country.iso);
      setOpposition(exists ? opposition.filter((c) => c.iso !== country.iso) : [...opposition, entry]);
      onSelectionAction?.({ role: 'opposition', action: exists ? 'remove' : 'add', country: entry });
      return;
    }
    setPortfolio?.(entry);
  };
  const moveTooltip = useCallback((event, country) => {
    const { offsetX, offsetY } = event.nativeEvent;
    cancelAnimationFrame(tooltipFrame.current);
    tooltipFrame.current = requestAnimationFrame(() => setTooltip({ x: offsetX + 14, y: offsetY + 14, name: country.name, iso: country.iso }));
  }, []);
  const hideTooltip = useCallback(() => {
    cancelAnimationFrame(tooltipFrame.current);
    setTooltip(null);
  }, []);

  const beginPan = useCallback((event) => {
    if (event.button !== undefined && event.button !== 0) return;
    if (event.target.closest?.('.mapTools')) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = { active: true, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, originX: view.x, originY: view.y, moved: false };
  }, [view.x, view.y]);

  const movePan = useCallback((event) => {
    const drag = dragRef.current;
    if (!drag.active || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) drag.moved = true;
    event.preventDefault();
    applyTransform({ scale: view.scale, x: drag.originX + dx, y: drag.originY + dy });
  }, [applyTransform, view.scale]);

  const endPan = useCallback((event) => {
    const drag = dragRef.current;
    if (!drag.active || drag.pointerId !== event.pointerId) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    const nextView = { scale: view.scale, x: drag.originX + event.clientX - drag.startX, y: drag.originY + event.clientY - drag.startY };
    setView(nextView);
    applyTransform(nextView);
    window.setTimeout(() => { dragRef.current.moved = false; }, 0);
    dragRef.current = { ...dragRef.current, active: false, pointerId: null };
  }, [applyTransform, view.scale]);

  return <div className="mapWrap">
    <div className="mapViewport"><svg className="pannableMap" viewBox="0 0 980 520" role="img" aria-label="Interactive real world map from Natural Earth geometry via world-atlas" onContextMenu={(e) => e.preventDefault()} onPointerDown={beginPan} onPointerMove={movePan} onPointerUp={endPan} onPointerCancel={endPan}>
      <defs><filter id="glow"><feGaussianBlur stdDeviation="3" result="blur" /><feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge></filter></defs>
      <rect className="ocean" width="980" height="520" />
      <g ref={mapGroupRef} transform={`translate(${view.x} ${view.y}) scale(${view.scale})`}>
      {countries.map((country) => {
        const isPortfolio = portfolioText && (country.iso.toLowerCase() === portfolioText || country.name.toLowerCase() === portfolioText);
        const isOpposition = oppositionIso.has(country.iso);
        return <path key={`${country.iso}-${country.name}`} tabIndex="0" d={country.d} data-iso={country.iso} className={`country ${isOpposition ? 'opposition' : ''} ${isPortfolio ? 'portfolio selected' : ''}`} onClick={() => toggle(country, 'portfolio')} onContextMenu={(e) => { e.preventDefault(); toggle(country, 'opposition'); }} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') toggle(country, keyboardRole); }} onMouseMove={(e) => moveTooltip(e, country)} onMouseLeave={hideTooltip}><title>{country.name} · {country.iso}</title></path>;
      })}
      </g>
    </svg></div>
    <div className="mapTools"><button type="button" className={keyboardRole === 'portfolio' ? 'active' : ''} onClick={() => setKeyboardRole('portfolio')}>Portfolio</button><button type="button" className={keyboardRole === 'opposition' ? 'active' : ''} onClick={() => setKeyboardRole('opposition')}>Opposition</button><button type="button" onClick={onUndo} disabled={!canUndo}>Undo</button><button type="button" onClick={() => setView((v) => ({ ...v, scale: Math.min(3, v.scale + 0.25) }))}>Zoom +</button><button type="button" onClick={() => setView((v) => ({ ...v, scale: Math.max(1, v.scale - 0.25) }))}>Zoom −</button><button type="button" onClick={() => setView({ scale: 1, x: 0, y: 0 })}>Reset</button><button type="button" onClick={() => setOpposition?.([])}>Clear opposition</button></div>
    <p className="mapLegend"><span>Left click: Portfolio</span><span>Right click: Opposition</span></p>
    {tooltip && <div className="tooltip show" style={{ left: tooltip.x, top: tooltip.y }}><b>{tooltip.name}</b><br />ISO {tooltip.iso}</div>}
    <p className="attribution">Map geometry: Natural Earth via world-atlas/topojson, rendered as SVG.</p>
  </div>;
}
