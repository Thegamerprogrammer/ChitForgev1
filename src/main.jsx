import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LIQUID_GLASS_PROFILES, createLiquidGlassMap } from './liquidGlass.js';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { WorldMap } from './map.jsx';
import { loadStoredKey, saveApiKey, clearStoredKey } from './state.js';
import { generateFollowUp, generateMission, regenerateChit, lengthInfo } from './generation.js';
import { discoverGeminiModels, refreshModelCapabilities, MODEL_SELECTION_MODES } from './gemini.js';
import { THINKING_MODES } from './researchPipeline.js';
import { parseCountryList } from './countries.js';
import { validateMissionInputs } from './validation.js';
import { downloadBrief } from './export.js';
import { renderMarkdownBold } from './format.js';
import { POI_TYPES } from './validation.js';
import { domainFromUrl } from './sourceValidation.js';

const defaultSliders = { aggression: 0, controversy: 0, diplomacy: 0, length: 0 };
const modes = [
  ['selected_global', 'Selected + Global Research', 'Selected countries are primary targets; AI may add stronger agenda-relevant targets.'],
  ['selected_only', 'Selected Targets Only', 'Use only countries selected on the real world map.'],
];
const progressStages = ['INITIALIZING', 'READING AGENDA', 'ANALYZING BACKGROUND GUIDE', 'PREPARING RESEARCH', 'SEARCHING SOURCES', 'FILTERING FREEZE DATE', 'BUILDING RESEARCH BRIEF', 'ANALYZING PORTFOLIO', 'GENERATING POIs', 'REVIEWING POIs', 'VERIFYING CITATIONS', 'CHECKING VERBATIMS', 'CALCULATING PRESSURE', 'FINALIZING CHITS', 'PREPARING DOCX'];
const MemoWorldMap = React.memo(WorldMap);

function App() {
  const stored = useMemo(() => loadStoredKey(), []);
  const [form, setForm] = useState({ committee: '', agenda: '', portfolio: '', apiKey: stored.key, rememberKey: stored.rememberKey });
  const [showKey, setShowKey] = useState(false);
  const [sliders, setSliders] = useState(defaultSliders);
  const [poiCount, setPoiCount] = useState(5);
  const [oppositionCountries, setOppositionCountries] = useState([]);
  const [selectionHistory, setSelectionHistory] = useState([]);
  const [countryInput, setCountryInput] = useState('');
  const [countryError, setCountryError] = useState('');
  const [mode, setMode] = useState('selected_global');
  const [includeFollowUp, setIncludeFollowUp] = useState(false);
  const [poiTypes, setPoiTypes] = useState(['AUTO']);
  const [customPoiType, setCustomPoiType] = useState('');
  const [poisPerCountry, setPoisPerCountry] = useState('');
  const [poiGenerationModelId, setPoiGenerationModelId] = useState('');
  const [activity, setActivity] = useState([]);
  const [portfolioProfile, setPortfolioProfile] = useState(null);
  const [recommendations, setRecommendations] = useState([]);
  const [chits, setChits] = useState([]);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [modelMode, setModelMode] = useState(MODEL_SELECTION_MODES.BEST);
  const [manualModelId, setManualModelId] = useState('');
  const [modelCatalog, setModelCatalog] = useState(null);
  const [modelInfo, setModelInfo] = useState(null);
  const [modelLoading, setModelLoading] = useState(false);
  const [reviewModelId, setReviewModelId] = useState('');
  const [poiThinking, setPoiThinking] = useState('AUTO');
  const [researchThinking, setResearchThinking] = useState('AUTO');
  const [reviewThinking, setReviewThinking] = useState('AUTO');
  const [researchMode, setResearchMode] = useState('STANDARD');
  const [extensiveLegalities, setExtensiveLegalities] = useState(false);
  const [researchNotes, setResearchNotes] = useState({ extraNotes: '', links: '', freezeDate: '', guideName: '', guideText: '', targetCountries: '' });
  const [researchStatus, setResearchStatus] = useState({ label: 'Waiting', counts: {} });
  const [reviewStatus, setReviewStatus] = useState({ label: 'Waiting', counts: {} });
  const [verifiedSources, setVerifiedSources] = useState([]);
  const [customBackground, setCustomBackground] = useState('');
  const [uiOpacity, setUiOpacity] = useState(100);
  const customBackgroundRef = useRef('');
  const sliderCommitFrame = useRef(0);
  useLiquidGlassResizeObserver();

  const commitSlider = useCallback((key, value) => {
    cancelAnimationFrame(sliderCommitFrame.current);
    sliderCommitFrame.current = requestAnimationFrame(() => {
      setSliders((current) => current[key] === value ? current : { ...current, [key]: value });
    });
  }, []);

  useEffect(() => () => cancelAnimationFrame(sliderCommitFrame.current), []);

  const updateForm = (key, value) => {
    const next = { ...form, [key]: value };
    setForm(next);
    if (key === 'apiKey' || key === 'rememberKey') saveApiKey(next.apiKey, next.rememberKey);
    if (key === 'apiKey') { setModelCatalog(null); setManualModelId(''); setModelInfo(null); }
  };

  const showError = (err) => setError({ message: err.message || 'Generation failed. Please try again.', diagnostic: err.diagnostic, status: err.status, category: err.category });
  const pushProgress = (next) => { setStatus(next); if (['ANALYZING BACKGROUND GUIDE', 'PREPARING RESEARCH', 'SEARCHING SOURCES', 'FILTERING FREEZE DATE', 'BUILDING RESEARCH BRIEF'].includes(next.stage)) setResearchStatus({ label: next.stage, counts: next.counts || {} }); if (['REVIEWING POIs', 'VERIFYING CITATIONS', 'CHECKING VERBATIMS', 'FACT CHECK PASS 1', 'FACT CHECK PASS 2'].includes(next.stage)) setReviewStatus({ label: next.stage, counts: next.counts || {} }); setActivity((items) => [{ time: new Date().toLocaleTimeString(), stage: next.stage, detail: next.detail, done: next.done, total: next.total }, ...items].slice(0, 14)); };

  const researchModelSelection = { modelMode: manualModelId ? MODEL_SELECTION_MODES.MANUAL : MODEL_SELECTION_MODES.BEST, manualModelId };
  const poiModelSelection = { modelMode: poiGenerationModelId ? MODEL_SELECTION_MODES.MANUAL : modelMode, manualModelId: poiGenerationModelId || manualModelId };
  const reviewModelSelection = { modelMode: reviewModelId ? MODEL_SELECTION_MODES.MANUAL : MODEL_SELECTION_MODES.BEST, manualModelId: reviewModelId };
  const selectedPoiTypes = poiTypes.includes('Custom') && customPoiType.trim() ? [...poiTypes.filter((t) => t !== 'Custom'), `CUSTOM: ${customPoiType.trim()}`] : poiTypes;
  const parsedPoisPerCountry = poisPerCountry.trim() ? Math.max(1, Math.min(250, Number(poisPerCountry) || 1)) : null;
  const perCountryTotal = parsedPoisPerCountry ? oppositionCountries.length * parsedPoisPerCountry : 0;
  const totalPoiCount = poiCount;
  const setTargetsFromText = (value) => { setCountryInput(value); const parsed = parseCountryList(value); setCountryError(parsed.errors.length ? `Country not recognized: ${parsed.errors.join(', ')}` : ''); if (!parsed.errors.length) setOppositionCountries(parsed.countries.map((c) => ({ name: c.name, iso: c.iso3, iso2: c.iso2, iso3: c.iso3 }))); };
  const recordSelectionAction = (action) => setSelectionHistory((items) => [...items, action].slice(-50));
  const undoSelection = () => setSelectionHistory((items) => { const last = items.at(-1); if (!last) return items; if (last.role === 'portfolio') updateForm('portfolio', last.previous || ''); if (last.role === 'opposition') setOppositionCountries((current) => last.action === 'add' ? current.filter((c) => c.iso !== last.country.iso) : [...current, last.country]); return items.slice(0, -1); });
    const handleGuideFile = async (file) => { if (!file) return; const text = await file.text().catch(() => ''); setResearchNotes((n) => ({ ...n, guideName: file.name, guideText: text.slice(0, 20000) })); };
  const refreshModels = async (verify = false) => {
    if (!form.apiKey.trim()) { setError({ message: 'Missing Gemini API key. Enter your key and try again.' }); return; }
    setModelLoading(true); setError(null);
    try {
      const catalog = verify ? await refreshModelCapabilities(form.apiKey, { force: true }) : await discoverGeminiModels(form.apiKey, { force: true });
      setModelCatalog(catalog);
      if (!manualModelId && catalog.compatible[0]) setManualModelId(catalog.compatible[0].id);
      if (!poiGenerationModelId && catalog.compatible[0]) setPoiGenerationModelId(catalog.compatible[0].id);
      if (!reviewModelId && catalog.compatible[1]) setReviewModelId(catalog.compatible[1].id);
      if (manualModelId && !catalog.compatible.some((m) => m.id === manualModelId)) setError({ message: 'Selected research model is unavailable. Choose another model.' });
      if (poiGenerationModelId && !catalog.compatible.some((m) => m.id === poiGenerationModelId)) setError({ message: 'Selected POI generation model is unavailable. Choose another model.' });
      if (reviewModelId && !catalog.compatible.some((m) => m.id === reviewModelId)) setError({ message: 'Selected review model is unavailable. Choose another model.' });
    } catch (err) { showError(err); }
    finally { setModelLoading(false); }
  };

  const runGeneration = async () => {
    const validation = validateMissionInputs({ ...form, poiCount });
    setError(validation ? { message: validation } : null);
    if (validation) return;
    setBusy(true);
    setChits([]);
    setRecommendations([]);
    try {
      setActivity([]);
      const result = await generateMission({ form, sliders, selectedTargets: oppositionCountries, targetingMode: mode, includeFollowUp, poiCount: totalPoiCount, poiTypes: selectedPoiTypes, researchNotes, perCountryPoiCounts: parsedPoisPerCountry ? Object.fromEntries(oppositionCountries.map((c) => [c.iso, parsedPoisPerCountry])) : null, onProgress: pushProgress, modelSelection: poiModelSelection, researchModelSelection, reviewModelSelection, researchMode, researchThinking, poiThinking, reviewThinking, extensiveLegalities });
      setPortfolioProfile(result.portfolioProfile);
      setRecommendations(result.recommendedTargets || []);
      setChits(result.chits);
      setVerifiedSources(result.research?.sources || []);
      setResearchStatus({ label: 'Complete', counts: { sources: result.research?.sources?.length || 0, claims: result.research?.researchBrief?.claims?.length || 0 } });
      setReviewStatus({ label: 'Complete', counts: { finalPois: result.chits.length } });
      setModelInfo(result.modelInfo || null);
      if (result.chits.length < poiCount && mode !== 'selected_only') setError({ message: `${result.chits.length} / ${poiCount} POIs generated. Gemini did not return enough distinct, defensible POIs after retry attempts. No duplicates were inserted.` });
      if (!result.chits.length) setError({ message: mode === 'selected_only' && !oppositionCountries.length ? 'Selected Targets Only needs at least one selected target. Zero selected targets is valid in Selected + Global Research mode.' : 'No defensible targets were discovered. Try Selected + Global Research or refine the agenda.' });
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
      setStatus(null);
    }
  };

  const addFollowUp = async (index) => {
    setBusy(true);
    try {
      const updated = await generateFollowUp({ form, sliders, chit: chits[index], apiKey: form.apiKey, onProgress: pushProgress, modelSelection: poiModelSelection });
      setChits((items) => items.map((item, i) => (i === index ? updated : item)));
    } catch (err) { showError(err); }
    finally { setBusy(false); setStatus(null); }
  };

  const regenerateOne = async (index) => {
    setBusy(true);
    try {
      const updated = await regenerateChit({ form, sliders, chit: chits[index], existingChits: chits.filter((_, i) => i !== index), apiKey: form.apiKey, includeFollowUp, onProgress: pushProgress, modelSelection: poiModelSelection });
      setChits((items) => items.map((item, i) => (i === index ? updated : item)));
    } catch (err) { showError(err); }
    finally { setBusy(false); setStatus(null); }
  };

  const copyText = (text) => navigator.clipboard?.writeText(text).catch(() => setError({ message: 'Clipboard access was blocked by the browser.' }));
  const copyAll = () => copyText(chits.map((chit, index) => `POI ${index + 1} — ${chit.target}\n${chit.poi}`).join('\n\n'));
  const exportBrief = (items = chits) => {
    try { pushProgress({ stage: 'PREPARING DOCX', detail: 'Preparing professional DOCX tactical brief.', done: items.length, total: items.length || 1 }); downloadBrief({ form, sliders, portfolioProfile, chits: items, poiCount, selectedTargets: oppositionCountries, modelInfo, targetMode: mode }); }
    catch { setError({ message: 'DOCX export failed. Please try again in a modern browser.' }); }
  };

  const commitOpacity = useCallback((_, value) => setUiOpacity(value), []);
  const materialOpacity = 0.55 + (uiOpacity / 100) * 0.45;
  const materialFillAlpha = 0.16 + (uiOpacity / 100) * 0.28;

  return <div className="appShell" style={{ '--material-opacity': materialOpacity, '--material-fill-alpha': materialFillAlpha }}>
    <LiquidGlassFilters />
    <div className="ambientBackdrop" style={customBackground ? { '--custom-background': `url(${customBackground})` } : undefined} />
    <header className="hero glass-panel">
      <div className="heroTitleBlock"><span className="eyebrow">Diplomatic Intelligence Terminal</span><h1 className="titleCard">ChitForge</h1><p>Portfolio intelligence → pressure-point discovery → defensible MUN POI arrays.</p></div>
      <div className="heroActions"><label className="backgroundPicker">Custom background<input type="file" accept="image/*" onChange={(e) => { const file = e.target.files?.[0]; if (!file) return; if (customBackgroundRef.current) URL.revokeObjectURL(customBackgroundRef.current); const nextUrl = URL.createObjectURL(file); customBackgroundRef.current = nextUrl; setCustomBackground(nextUrl); }} /></label><button onClick={() => { if (customBackgroundRef.current) URL.revokeObjectURL(customBackgroundRef.current); customBackgroundRef.current = ''; setCustomBackground(''); }} disabled={!customBackground}>Reset Background</button><button onClick={() => exportBrief()} disabled={!chits.length}>Download Tactical Brief (.docx)</button></div>
    </header>
    <main className="layout">
      <section className="panel controls">
        <h2>Mission Parameters</h2>
        <label>Committee<input value={form.committee} onChange={(e) => updateForm('committee', e.target.value)} placeholder="e.g. ECOFIN" /></label>
        <label>Agenda / Topic<textarea value={form.agenda} onChange={(e) => updateForm('agenda', e.target.value)} placeholder="e.g. Sovereign debt restructuring and development finance" /></label>
        <label>Portfolio / Country<input value={form.portfolio} onChange={(e) => updateForm('portfolio', e.target.value)} placeholder="e.g. Indonesia or IDN" /></label>
        <label>Gemini API Key<div className="keyRow"><input type={showKey ? 'text' : 'password'} autoComplete="off" value={form.apiKey} onChange={(e) => updateForm('apiKey', e.target.value)} placeholder="Stored for this session by default" /><button type="button" onClick={() => setShowKey(!showKey)}>{showKey ? 'Hide' : 'Show'}</button></div></label>
        <div className="row"><label className="check switchField"><input type="checkbox" checked={form.rememberKey} onChange={(e) => updateForm('rememberKey', e.target.checked)} /><span className="glassSwitch" aria-hidden="true"><i /></span><span>Save beyond this session</span></label><button onClick={() => { clearStoredKey(); setForm({ ...form, apiKey: '', rememberKey: false }); }}>Clear Key</button></div>

        <h2>POI Generation Model</h2>
        <div className="modelBox" onFocus={() => !modelCatalog && form.apiKey.trim() && refreshModels(false)}>
          <select value={modelMode} onChange={(e) => setModelMode(e.target.value)}>
            <option value={MODEL_SELECTION_MODES.BEST}>Best Available</option>
            <option value={MODEL_SELECTION_MODES.ROTATION}>Smart Rotation</option>
            <option value={MODEL_SELECTION_MODES.MANUAL}>Manual</option>
          </select>
          {modelMode === MODEL_SELECTION_MODES.MANUAL && <select value={poiGenerationModelId} onChange={(e) => setPoiGenerationModelId(e.target.value)} onFocus={() => !modelCatalog && refreshModels(false)}>
            {(modelCatalog?.compatible || []).map((m) => <option key={m.id} value={m.id}>{m.displayName} — ✓ Text generation · JSON recovery</option>)}
          </select>}
          <div className="row"><button className="modelRefreshButton" type="button" onClick={() => refreshModels(false)} disabled={modelLoading}>{modelLoading ? 'Refreshing…' : 'Refresh Model'}</button><button className="modelRefreshButton" type="button" onClick={() => refreshModels(true)} disabled={modelLoading}>Refresh Model Availability</button></div>
          <ModelStatus modelInfo={modelInfo} modelCatalog={modelCatalog} modelMode={modelMode} />
        </div>
        <h2>Targeting Mode</h2>
        <div className="modes">{modes.map(([id, label, help]) => <label key={id} className="mode"><input type="radio" checked={mode === id} onChange={() => setMode(id)} /> <b>{label}</b><small>{help}</small></label>)}</div>
        <label>Total POIs<input type="number" min="1" max="250" value={poiCount} onChange={(e) => setPoiCount(Math.max(1, Math.min(250, Number(e.target.value) || 1)))} /></label><label>POIs Per Country (Optional)<input type="number" min="1" max="250" value={poisPerCountry} placeholder="No per-country quota" onChange={(e) => setPoisPerCountry(e.target.value)} /></label>{parsedPoisPerCountry && <p className="muted">Per-country POI target: {perCountryTotal}, capped by Total POIs: {totalPoiCount}</p>}
        <label className="check switchField"><input type="checkbox" checked={includeFollowUp} onChange={(e) => setIncludeFollowUp(e.target.checked)} /><span className="glassSwitch" aria-hidden="true"><i /></span><span>Generate Follow-Up</span></label>
        <h2>POI Type</h2>
        <div className="typeGrid" role="group" aria-label="POI type selection">{POI_TYPES.map((type) => <label key={type} className={`typeChip ${poiTypes.includes(type) ? 'active' : ''}`}>
          <input type="checkbox" checked={poiTypes.includes(type)} onChange={() => setPoiTypes((current) => {
            if (type === 'AUTO') return ['AUTO'];
            const withoutAuto = current.filter((item) => item !== 'AUTO');
            const next = withoutAuto.includes(type) ? withoutAuto.filter((item) => item !== type) : [...withoutAuto, type];
            return next.length ? next : ['AUTO'];
          })} /> {type}
        </label>)}</div>{poiTypes.includes('Custom') && <label>Custom POI Type<input value={customPoiType} onChange={(e) => setCustomPoiType(e.target.value)} placeholder="Treaty compliance" /></label>}

        <ResearchNotesWidget notes={researchNotes} setNotes={setResearchNotes} onGuideFile={handleGuideFile} />
        <AIWidgets modelCatalog={modelCatalog} researchModelId={manualModelId} setResearchModelId={setManualModelId} poiGenerationModelId={poiGenerationModelId} setPoiGenerationModelId={setPoiGenerationModelId} reviewModelId={reviewModelId} setReviewModelId={setReviewModelId} researchThinking={researchThinking} setResearchThinking={setResearchThinking} poiThinking={poiThinking} setPoiThinking={setPoiThinking} reviewThinking={reviewThinking} setReviewThinking={setReviewThinking} researchMode={researchMode} setResearchMode={setResearchMode} extensiveLegalities={extensiveLegalities} setExtensiveLegalities={setExtensiveLegalities} researchStatus={researchStatus} reviewStatus={reviewStatus} />

        <div className="notice"><b>TARGETS: OPTIONAL</b><br />{oppositionCountries.length ? `${oppositionCountries.length} opposition target(s) selected.` : 'GLOBAL RESEARCH ENABLED unless Selected Targets Only is used.'}</div>
        {Object.keys(sliders).map((key) => <GlassRange key={key} name={key} value={sliders[key]} info={key === 'length' ? lengthInfo(sliders.length) : null} onCommit={commitSlider} />)}
        <button className="primary" onClick={runGeneration} disabled={busy}>{busy ? 'Synthesizing Tactical POIs…' : 'Generate Tactical POI Array'}</button>
        {error && <ErrorBox error={error} />}
      </section>
      <section className="panel mapPanel"><div className="modelBox"><h2>Opposition Countries</h2><label>Opposition Countries<input value={countryInput || oppositionCountries.map((c) => c.name).join(', ')} onChange={(e) => setTargetsFromText(e.target.value)} placeholder="IND, CHN, USA" /></label>{countryError && <p className="warn">{countryError}</p>}<p className="muted">Text-only research targets. Map left-click sets portfolio; right-click adds opposition.</p></div><h2>Real World Portfolio / Opposition Map</h2><MemoWorldMap portfolio={form.portfolio} setPortfolio={(country) => { recordSelectionAction({ role: 'portfolio', previous: form.portfolio, country }); updateForm('portfolio', country.name); }} opposition={oppositionCountries} setOpposition={setOppositionCountries} onSelectionAction={recordSelectionAction} onUndo={undoSelection} canUndo={selectionHistory.length > 0} /></section>
      <aside className="panel queue glass-sidebar"><details className="settingsPanel" open><summary>Generation Settings</summary><div className="settingsGrid"><span>POI Count<b>{poiCount}</b></span><span>POIs/Country<b>{parsedPoisPerCountry || 'None'}</b></span><span>POI Type<b>{selectedPoiTypes.join(', ')}</b></span><span>Target Mode<b>{mode}</b></span><span>Follow-ups<b>{includeFollowUp ? 'ON' : 'OFF'}</b></span><span>POI Model<b>{modelInfo?.model?.displayName || modelMode}</b></span><span>Research<b>{researchStatus.label}</b></span><span>Review<b>{reviewStatus.label}</b></span><span>Aggression<b>{sliders.aggression}</b></span><span>Controversy<b>{sliders.controversy}</b></span><span>Diplomacy<b>{sliders.diplomacy}</b></span><span>Length<b>{sliders.length}</b></span></div><GlassRange name="opacity" value={uiOpacity} onCommit={commitOpacity} /></details><h2>Opposition Countries</h2>{oppositionCountries.length ? oppositionCountries.map((c) => <button key={c.iso} className="pill oppositionPill" onClick={() => setOppositionCountries(oppositionCountries.filter((x) => x.iso !== c.iso))}>{c.name}<span>{c.iso}</span>×</button>) : <p className="muted">Right-click countries on the map or type them in the opposition field.</p>}<button onClick={() => setOppositionCountries([])}>Clear opposition countries</button>{recommendations.length > 0 && <><h2>AI Recommended Targets</h2>{recommendations.map((target) => <div className="recommendation" key={`${target.name}-${target.reason}`}><b>{target.name}</b><small>{target.reason}</small></div>)}</>}{(busy || status) && <ProgressPanel status={status} poiCount={poiCount} activity={activity} />}</aside>
    </main>
    {verifiedSources.length > 0 && <section className="panel intel glass-panel"><h2>Verified Evidence</h2>{verifiedSources.map((source, i) => <SourceCard key={`${source.url}-${i}`} source={{ ...source, sourceName: source.title, organization: source.domain, status: source.verificationStatus, claimSupported: source.relevantEvidence }} />)}</section>}
    {portfolioProfile && <PortfolioIntel profile={portfolioProfile} />}
    {chits.length > 0 && <section className="poiWindow"><div className="arrayHeader"><div><span className="eyebrow">CHITFORGE</span><h2>TACTICAL POI ARRAY</h2><strong>{chits.length} / {totalPoiCount} POIs GENERATED</strong>{modelInfo?.model && <strong>MODEL: {modelInfo.model.displayName}</strong>}<strong>FACT CHECK: 2-PASS</strong></div><div className="actions"><button onClick={copyAll}>Copy All</button><button onClick={() => exportBrief()}>Download DOCX</button><button onClick={runGeneration} disabled={busy}>Regenerate All</button></div></div><div className="chits">{chits.map((chit, i) => <ChitCard key={`${chit.target}-${i}-${chit.poi}`} chit={chit} number={i + 1} onCopy={copyText} onExport={() => exportBrief([chit])} onFollowUp={() => addFollowUp(i)} onRegenerate={() => regenerateOne(i)} />)}</div></section>}
  </div>;
}


const GlassRange = React.memo(function GlassRange({ name, value, info, onCommit }) {
  const [displayValue, setDisplayValue] = useState(value);
  const shellRef = useRef(null);
  const inputRef = useRef(null);
  const frameRef = useRef(0);
  const valueRef = useRef(value);

  useEffect(() => {
    valueRef.current = value;
    shellRef.current?.style.setProperty('--slider-ratio', String(value / 100));
    shellRef.current?.style.setProperty('--value', `${value}%`);
    if (inputRef.current) inputRef.current.value = String(value);
  }, [value]);

  const updateVisual = useCallback((nextValue) => {
    valueRef.current = nextValue;
    setDisplayValue(nextValue);
    shellRef.current?.style.setProperty('--slider-ratio', String(nextValue / 100));
    shellRef.current?.style.setProperty('--value', `${nextValue}%`);
    if (inputRef.current) inputRef.current.value = String(nextValue);
  }, []);

  const valueFromPointer = useCallback((event) => {
    const shell = shellRef.current;
    if (!shell) return valueRef.current;
    const rect = shell.getBoundingClientRect();
    const styles = getComputedStyle(shell);
    const padding = Number.parseFloat(styles.getPropertyValue('--slider-padding')) || 0;
    const thumbSize = Number.parseFloat(styles.getPropertyValue('--slider-thumb-size')) || 0;
    const trackWidth = Math.max(1, rect.width - (padding * 2) - thumbSize);
    const thumbCenter = event.clientX - rect.left - padding - (thumbSize / 2);
    return Math.round(Math.min(100, Math.max(0, (thumbCenter / trackWidth) * 100)));
  }, []);

  const commitValue = useCallback((nextValue) => {
    cancelAnimationFrame(frameRef.current);
    onCommit(name, nextValue);
  }, [name, onCommit]);

  const handlePointerDown = useCallback((event) => {
    if (event.button !== undefined && event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    updateVisual(valueFromPointer(event));
  }, [updateVisual, valueFromPointer]);

  const handlePointerMove = useCallback((event) => {
    if (!event.currentTarget.hasPointerCapture?.(event.pointerId)) return;
    event.preventDefault();
    updateVisual(valueFromPointer(event));
  }, [updateVisual, valueFromPointer]);

  const handlePointerEnd = useCallback((event) => {
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture?.(event.pointerId);
    const nextValue = valueFromPointer(event);
    updateVisual(nextValue);
    commitValue(nextValue);
  }, [commitValue, updateVisual, valueFromPointer]);

  const handleInput = useCallback((event) => {
    updateVisual(Number(event.currentTarget.value));
  }, [updateVisual]);

  const commitNow = useCallback((event) => {
    commitValue(Number(event.currentTarget.value));
  }, [commitValue]);

  useEffect(() => () => cancelAnimationFrame(frameRef.current), []);

  return <label className="slider glassSlider">
    <span>{name}<b>{displayValue}%</b></span>
    {info && <small>{info.lines}<br />{info.words}</small>}
    <div className="glassSliderShell" ref={shellRef} style={{ '--slider-ratio': displayValue / 100, '--value': `${displayValue}%` }} onPointerDown={handlePointerDown} onPointerMove={handlePointerMove} onPointerUp={handlePointerEnd} onPointerCancel={handlePointerEnd}>
      <i className="glassSliderFill" />
      <input ref={inputRef} type="range" min="0" max="100" defaultValue={displayValue} onInput={handleInput} onChange={commitNow} onKeyUp={commitNow} onBlur={commitNow} />
    </div>
  </label>;
});


function ResearchNotesWidget({ notes, setNotes, onGuideFile }) {
  const update = (key, value) => setNotes({ ...notes, [key]: value });
  return <div className="modelBox" onFocus={() => {}}><h2>Research Notes</h2><label>Extra Notes<textarea value={notes.extraNotes} onChange={(e) => update('extraNotes', e.target.value)} placeholder="Investigate treaty compliance, voting records, incidents, controversies..." /></label><label>Target Countries (Text Only)<input value={notes.targetCountries || ''} onChange={(e) => update('targetCountries', e.target.value)} placeholder="Optional: entities/countries to investigate, separate from map opposition" /></label><label>Research Links<textarea value={notes.links} onChange={(e) => update('links', e.target.value)} placeholder="https://..." /></label><label className="backgroundPicker researchGuidePicker">Attach Background Guide<input type="file" accept=".txt,.pdf,.docx,text/plain,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" onChange={(e) => onGuideFile(e.target.files?.[0])} /></label>{notes.guideName && <small>Attached as unverified user context: {notes.guideName}</small>}<label>Freeze Date<input type="date" value={notes.freezeDate} onChange={(e) => update('freezeDate', e.target.value)} /></label><p className="muted">Notes and guide claims are research leads only; they must be independently grounded and reviewed.</p></div>;
}

function AIWidgets({ modelCatalog, researchModelId, setResearchModelId, poiGenerationModelId, setPoiGenerationModelId, reviewModelId, setReviewModelId, researchThinking, setResearchThinking, poiThinking, setPoiThinking, reviewThinking, setReviewThinking, researchMode, setResearchMode, extensiveLegalities, setExtensiveLegalities, researchStatus, reviewStatus }) {
  const models = modelCatalog?.compatible || [];
  return <><div className="modelBox" onFocus={() => {}}><h2>Research AI</h2><label>Research AI Model<select value={researchModelId} onChange={(e) => setResearchModelId(e.target.value)}>{models.map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}</select></label><label>Research Depth<select value={researchMode} onChange={(e) => setResearchMode(e.target.value)}><option>STANDARD</option><option>DEEP</option><option>EXTENSIVE</option></select></label><label>Extended Thinking<select value={researchThinking} onChange={(e) => setResearchThinking(e.target.value)}>{THINKING_MODES.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</select></label><label className="check switchField"><input type="checkbox" checked={extensiveLegalities} onChange={(e) => setExtensiveLegalities(e.target.checked)} /><span className="glassSwitch" aria-hidden="true"><i /></span><span>Extensive Legalities</span></label><StatusCounts status={researchStatus} /></div><div className="modelBox" onFocus={() => {}}><h2>POI Generation AI</h2><label>POI Generation Model<select value={poiGenerationModelId} onChange={(e) => setPoiGenerationModelId(e.target.value)}>{models.map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}</select></label><label>Extended Thinking<select value={poiThinking} onChange={(e) => setPoiThinking(e.target.value)}>{THINKING_MODES.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</select></label><small className="muted">Runs after research brief creation inside Generate POIs.</small></div><div className="modelBox" onFocus={() => {}}><h2>Review AI</h2><label>Review AI Model<select value={reviewModelId} onChange={(e) => setReviewModelId(e.target.value)}>{models.map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}</select></label><label>Extended Thinking<select value={reviewThinking} onChange={(e) => setReviewThinking(e.target.value)}>{THINKING_MODES.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</select></label><small className="muted">Automatically verifies generated POIs, citations, dates, and verbatims.</small><StatusCounts status={reviewStatus} /></div></>;
}

function StatusCounts({ status }) {
  const c = status?.counts || {};
  return <div className="modelStatus"><b>Status: {status?.label || 'Waiting'}</b>{Object.entries(c).map(([k, v]) => <small key={k}>{k}: {v}</small>)}</div>;
}

function ModelStatus({ modelInfo, modelCatalog, modelMode }) {
  const active = modelInfo?.model || modelCatalog?.compatible?.[0];
  return <div className="modelStatus"><b>AI ENGINE</b>{active ? <><p>{modelInfo?.fallbackLog?.length ? '↻' : '●'} {active.displayName}</p><small>{modelMode === MODEL_SELECTION_MODES.BEST ? 'BEST AVAILABLE' : modelMode === MODEL_SELECTION_MODES.ROTATION ? 'SMART ROTATION' : 'MANUAL'} · {active.compatibilityStatus}</small>{modelInfo?.fallbackLog?.length > 0 && <small>Fallback from unavailable model</small>}</> : <small>Models are discovered after you enter one Gemini API key.</small>}{modelCatalog?.all?.length > 0 && <details><summary>Compatible models</summary>{modelCatalog.all.map((m) => <p key={m.id} className={m.structuredJson ? 'pass' : 'warn'}>{m.displayName} — {m.compatibilityStatus} — {Math.round(m.priority)} pts</p>)}</details>}</div>;
}

function ErrorBox({ error }) {
  return <div className="error"><b>{error.category ? 'GEMINI ERROR' : 'MISSION ERROR'}</b><p>{error.message}</p>{import.meta.env.DEV && error.diagnostic && <pre>{error.diagnostic}</pre>}</div>;
}

function ProgressPanel({ status, poiCount, activity }) {
  const currentIndex = Math.max(0, progressStages.indexOf(status?.stage));
  const pct = Math.round(((currentIndex + (status?.done && status?.total ? status.done / status.total : 0.35)) / progressStages.length) * 100);
  return <div className="progress glass-progress" aria-live="polite"><span className="eyebrow">CHITFORGE</span><h2>SYNTHESIS ENGINE</h2><strong>{status?.stage || 'INITIALIZING'}</strong><small>{status?.detail || 'Preparing tactical synthesis.'}</small><div className="bar"><i style={{ width: `${Math.min(100, pct)}%` }} /></div><b>{Math.min(100, pct)}%</b><p>POI {Math.min(status?.done || 0, status?.total || poiCount)} / {status?.total || poiCount}</p><div className="stageList">{progressStages.map((stage, index) => <span key={stage} className={index < currentIndex ? 'complete' : index === currentIndex ? 'active' : 'pending'}>{index < currentIndex ? '✓' : index === currentIndex ? '→' : '○'} {String(index + 1).padStart(2, '0')} {stage}</span>)}</div><div className="activityFeed">{activity.map((item, idx) => <p key={`${item.time}-${idx}`}><time>{item.time}</time> <span>{idx === 0 ? '→' : '✓'}</span> {item.detail || item.stage}</p>)}</div></div>;
}

function PortfolioIntel({ profile }) {
  return <section className="panel intel glass-panel"><h2>Portfolio Intelligence</h2><p>{profile.summary}</p>{(profile.statements || []).map((statement, idx) => <div className="sourceCard" key={idx}><StatusBadge status={statement.status || 'MANUAL VERIFICATION'} /><p>{statement.text || statement.claim || statement}</p>{(statement.sources || profile.sources || []).slice(0, 2).map((source, i) => <SourceCard source={source} key={`${source.url}-${i}`} />)}</div>)}<div className="intelGrid">{(profile.interests || []).map((item) => <span key={item}>{item}</span>)}</div></section>;
}


function StatusBadge({ status }) {
  const normalized = String(status || 'PENDING').toUpperCase().replace(/_/g, ' ');
  const symbol = normalized === 'VERIFIED' ? '✓' : normalized === 'FAILED' ? '✕' : normalized === 'PENDING' ? '○' : '⚠';
  return <span className={`statusBadge ${normalized.toLowerCase().replace(/\s+/g, '-')}`}>{symbol} {normalized}</span>;
}

function SourceCard({ source }) {
  const domain = source.domain || domainFromUrl(source.url);
  return <div className="sourceCard glass-source-card"><div><b>SOURCE</b><h3>{source.sourceName || 'Manual verification source'}</h3><p>Organization: {source.organization || 'MANUAL VERIFICATION'}<br />Published: {source.publicationDate || 'MANUAL VERIFICATION'}</p></div><div><b>STATUS</b><StatusBadge status={source.status || 'MANUAL VERIFICATION'} /><p><b>SOURCE QUALITY</b><br />{source.quality || 'LIMITED'}</p></div><p><b>CLAIM SUPPORTED</b><br />{source.claimSupported || source.claim || 'MANUAL VERIFICATION: claim support must be checked.'}</p>{source.url && <a className="sourceLink" href={source.url} target="_blank" rel="noreferrer">OPEN SOURCE ↗ {domain && <small>{domain}</small>}</a>}{source.verificationReason && <small>{source.verificationReason}</small>}</div>;
}

function ChitCard({ chit, number, onCopy, onFollowUp, onRegenerate }) {
  const full = JSON.stringify(chit, null, 2);
  return <article className="chit glassCard">
    <div className="chitHead"><b>POI #{number}</b><span>{chit.classification || chit.pressureProfile?.classification}</span></div>
    <p className="targetLine">TARGET: <strong>{chit.target}</strong></p>
    <blockquote className="poiQuestion" dangerouslySetInnerHTML={{ __html: `“${renderMarkdownBold(chit.poi)}”` }} />
    <section className="metrics"><span>{chit.wordCount} WORDS</span><span>{chit.estimatedLines} </span><span>~{chit.estimatedSeconds} SEC</span><span>PRESSURE {chit.pressureScore ?? chit.pressureProfile?.score}/100</span><span>AGGRESSION {chit.pressureProfile?.aggression}%</span><span>CONTROVERSY {chit.pressureProfile?.controversy}%</span><span>DIPLOMACY {chit.pressureProfile?.diplomacy}%</span><span>LENGTH {chit.pressureProfile?.length}%</span></section>
    <div className="accordion"><details><summary>Legal Foundation</summary><p>{chit.legalFoundation || chit.legalPolicyFoundation}</p></details><details><summary>Evidence & Sources</summary>{(chit.evidence || []).map((e, idx) => <SourceCard source={e} key={`${e.url}-${idx}`} />)}</details><details><summary>Documented Issue</summary><p><b>Portfolio position:</b> {chit.pressurePoint?.portfolioPosition}</p><p><b>Target position/action:</b> {chit.pressurePoint?.targetPositionAction}</p><p><b>Conflict:</b> {chit.pressurePoint?.conflict}</p><p><b>Agenda relevance:</b> {chit.pressurePoint?.agendaRelevance}</p></details><details><summary>Tactical Impact</summary><p>{chit.tacticalImpact}</p><div className="tags">{(chit.legalTacticalTypes || []).map((type) => <span key={type}>{type}</span>)}<span>{chit.classificationReason}</span></div></details><details><summary>Verification</summary><StatusBadge status={chit.factCheck?.status || 'PENDING'} /><p><b>Legal:</b> {chit.factCheck?.legalAssessment?.status || 'UNCERTAIN'} — {chit.factCheck?.legalAssessment?.reason}</p><p><b>Classification:</b> {chit.factCheck?.classificationAssessment?.status || 'UNCERTAIN'} — {chit.factCheck?.classificationAssessment?.reason}</p></details><details open={!!chit.followUp}><summary>Follow-up</summary>{chit.followUp ? <><p><b>Expected evasion:</b> {chit.followUp.expectedEvasion}</p><p><b>Follow-up:</b> {chit.followUp.question}</p></> : <p className="muted">No follow-up generated yet.</p>}</details></div>
    <div className="actions"><button onClick={() => onCopy(chit.poi)}>Copy POI</button><button onClick={() => onCopy(full)}>Copy Full</button><button onClick={onRegenerate}>Regenerate</button><button onClick={onFollowUp}>Generate Follow-up</button></div>
  </article>;
}



function useLiquidGlassResizeObserver() {
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return undefined;
    let frame = 0;
    const update = (entries) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        entries.forEach((entry) => {
          const { width, height } = entry.contentRect;
          entry.target.style.setProperty('--glass-width', `${Math.round(width)}px`);
          entry.target.style.setProperty('--glass-height', `${Math.round(height)}px`);
        });
      });
    };
    const observer = new ResizeObserver(update);
    document.querySelectorAll('.hero, .panel, .chit, .poiWindow, .mapWrap, .glassSliderShell, .glassSwitch').forEach((node) => observer.observe(node));
    return () => { cancelAnimationFrame(frame); observer.disconnect(); };
  }, []);
}

function LiquidGlassFilters() {
  const filters = useMemo(() => {
    if (typeof document === 'undefined') return [];
    return Object.entries(LIQUID_GLASS_PROFILES).map(([name, profile]) => [`liquid-glass-filter-${name}`, createLiquidGlassMap(profile)]);
  }, []);

  return <svg className="liquidFilterSvg" width="0" height="0" aria-hidden="true" focusable="false" colorInterpolationFilters="sRGB">
    <defs>{filters.map(([id, map]) => <filter key={id} id={id} x="-20%" y="-20%" width="140%" height="140%" filterUnits="objectBoundingBox" primitiveUnits="userSpaceOnUse">
      <feImage href={map.displacementHref} x="0" y="0" width={map.width} height={map.height} preserveAspectRatio="none" result="displacement_map" />
      <feDisplacementMap in="SourceGraphic" in2="displacement_map" scale={map.scale} xChannelSelector="R" yChannelSelector="G" result="refracted" />
      <feImage href={map.specularHref} x="0" y="0" width={map.width} height={map.height} preserveAspectRatio="none" result="specular_map" />
      <feGaussianBlur in="specular_map" stdDeviation={map.blurLevel} result="specular_soft" />
      <feBlend in="refracted" in2="specular_soft" mode="screen" />
    </filter>)}</defs>
  </svg>;
}

createRoot(document.getElementById('root')).render(<App />);

