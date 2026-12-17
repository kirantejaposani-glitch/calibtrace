// CalibTrace: when a lab instrument is found out of tolerance, find every
// test that used it since its last passing calibration.
//
// How the data looks in Jira (one space, for example "Calibration Lab"):
//   - Test tickets carry the label  instrument-<ID>   (for example instrument-PG-12)
//     and say "Test date: YYYY-MM-DD" in their description.
//   - Calibration records carry the label  calibration-<ID>
//     and say "last passed calibration on YYYY-MM-DD" in their description.
//
// Everything runs in the browser with requestJira, which calls Jira as the
// signed-in user, so Jira's own permissions decide what the app may see or change.
import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Button,
  DatePicker,
  DynamicTable,
  Heading,
  Inline,
  Label,
  Link,
  Lozenge,
  ProgressBar,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Text,
} from '@forge/react';
import { view } from '@forge/bridge';

import {
  DISPOSITIONS,
  buildInstruments,
  createSampleData,
  flagIssue,
  loadIssues,
  postSummary,
  today,
  trace,
} from './lib';

const testRows = (tests, withRisk, flagLabel) => tests.map((t) => ({
  key: t.key,
  cells: [
    { key: 'k', content: <Link href={`/browse/${t.key}`} openNewTab>{t.key}</Link> },
    { key: 's', content: <Text>{t.summary}</Text> },
    { key: 'd', content: <Text>{t.testDate || 'no date'}</Text> },
    { key: 'st', content: <Lozenge>{t.status}</Lozenge> },
  ].concat(!withRisk ? [] : [{
      key: 'r',
      content: (
        <Inline space="space.050">
          {t.done && !t.disposition && <Lozenge appearance="removed">Released: high risk</Lozenge>}
          {t.done && t.disposition && <Lozenge>Released</Lozenge>}
          {!t.done && <Lozenge appearance="moved">Still in lab</Lozenge>}
          {t.disposition
            ? <Lozenge appearance={t.disposition === 'quarantined' ? 'removed' : 'success'}>{DISPOSITIONS[t.disposition] || t.disposition}</Lozenge>
            : (t.labels || []).includes(flagLabel) && <Lozenge appearance="inprogress">Flagged: awaiting review</Lozenge>}
        </Inline>
      ),
  }]),
}));

const headFor = (withRisk) => ({
  cells: [
    { key: 'k', content: 'Work item' },
    { key: 's', content: 'Test' },
    { key: 'd', content: 'Test date' },
    { key: 'st', content: 'Status' },
  ].concat(withRisk ? [{ key: 'r', content: 'Risk' }] : []),
});

const App = () => {
  const [projectKey, setProjectKey] = useState('');
  const [instruments, setInstruments] = useState(null);
  const [error, setError] = useState('');
  const [chosen, setChosen] = useState(null);
  const [failedOn, setFailedOn] = useState(today());
  const [result, setResult] = useState(null);
  const [flagging, setFlagging] = useState(false);
  const [flagged, setFlagged] = useState('');
  const [flagError, setFlagError] = useState('');
  const [truncated, setTruncated] = useState(false);
  const [creating, setCreating] = useState(false);
  const [sampleError, setSampleError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [summaryNote, setSummaryNote] = useState('');

  // Reads the space's labelled work items and builds the instrument list.
  const reload = async (key) => {
    const { issues, truncated: cut } = await loadIssues(key);
    const map = buildInstruments(issues);
    setTruncated(cut);
    setInstruments(map);
    return map;
  };

  // Load the space and its work items once when the page opens.
  useEffect(() => {
    (async () => {
      try {
        const context = await view.getContext();
        const key = context.extension.project.key;
        setProjectKey(key);
        await reload(key);
      } catch (err) {
        setError(err.message || String(err));
      }
    })();
  }, []);

  // Creates the sample items, then reads the space again so they appear.
  // Jira's search can take a moment to see brand-new items, so we retry briefly.
  // A problem here is shown next to the button and does not hide the page.
  const addSampleData = async () => {
    setCreating(true);
    setSampleError('');
    try {
      await createSampleData(projectKey);
      for (let tries = 0; tries < 5; tries += 1) {
        const map = await reload(projectKey);
        if (map['PG-90'] && map['PG-90'].tests.length >= 4) break;
        await new Promise((r) => setTimeout(r, 1500));
      }
    } catch (err) {
      setSampleError(err.message || String(err));
    }
    setCreating(false);
  };

  if (error) {
    return <SectionMessage appearance="error" title="CalibTrace could not read this space"><Text>{error}</Text></SectionMessage>;
  }
  if (!instruments) return <Spinner label="Reading work items" />;

  const ids = Object.keys(instruments).sort();
  if (!ids.length) {
    return (
      <Stack space="space.200">
        <SectionMessage appearance="information" title="No instruments found yet">
          <Text>Open any work item and use its CalibTrace panel: mark it as a test that used an instrument, or as a calibration record. Then come back here.</Text>
          <Text>Just trying CalibTrace? Add a sample pressure gauge (PG-90) with one calibration record and four tests, one of them already shipped.</Text>
        </SectionMessage>
        {sampleError && <SectionMessage appearance="error" title="Sample data could not be added"><Text>{sampleError}</Text></SectionMessage>}
        <Inline>
          <Button appearance="primary" isDisabled={creating} onClick={addSampleData}>
            {creating ? 'Adding sample data...' : 'Add sample data'}
          </Button>
        </Inline>
      </Stack>
    );
  }

  const inst = chosen ? instruments[chosen] : null;
  const options = ids.map((id) => ({ label: `${id} (${instruments[id].tests.length} ${instruments[id].tests.length === 1 ? 'test' : 'tests'})`, value: id }));

  // A failure date before the last passing calibration cannot be right for that
  // calibration, so we warn instead of reporting "no tests affected".
  const backdated = Boolean(inst && inst.lastPass && failedOn < inst.lastPass);

  // How many suspect tests have no recorded review outcome yet.
  const pending = result ? result.suspect.filter((t) => !t.disposition).length : 0;

  // How many suspect tests still need flagging (the rest were flagged before).
  const unflagged = result && inst
    ? result.suspect.filter((t) => !(t.labels || []).includes(`recheck-${inst.id}`)).length
    : 0;

  // Reads the space again and re-runs the trace, e.g. after outcomes were
  // recorded on work items in other tabs.
  const refresh = async () => {
    setRefreshing(true);
    try {
      const map = await reload(projectKey);
      if (map[chosen]) setResult(trace(map[chosen], failedOn));
    } catch (err) {
      setFlagError(err.message || String(err));
    }
    setRefreshing(false);
  };

  // Posts the whole investigation as one comment on the calibration record.
  const postInvestigation = async () => {
    setSummaryNote('');
    const lines = [
      `CalibTrace out-of-tolerance investigation: ${inst.id}`,
      `Last passing calibration: ${inst.lastPass || 'none on record'}. Failure found on: ${failedOn}. Summary posted: ${today()}.`,
      `Suspect tests: ${result.suspect.length}. Reviewed: ${result.suspect.length - pending}. Still open: ${pending}.`,
      ...result.suspect.map((t) => `- ${t.key} ${t.summary} | tested ${t.testDate || 'no date'} | ${t.done ? 'released' : 'in lab'} | ${t.disposition ? DISPOSITIONS[t.disposition] : 'awaiting review'}`),
      `Not affected: ${result.cleared.length ? result.cleared.map((t) => t.key).join(', ') : 'none'}.`,
    ];
    try {
      await postSummary(inst.calKey, lines);
      setSummaryNote(`Investigation summary posted on ${inst.calKey}.`);
    } catch (err) {
      setFlagError(err.message || String(err));
    }
  };

  const runTrace = () => {
    setSummaryNote('');
    setFlagged('');
    setFlagError('');
    setResult(trace(inst, failedOn));
  };

  // Flags each suspect test once. Tests that already carry the recheck label
  // (flagged earlier) are skipped, so pressing the button again adds no duplicates.
  // A problem on one work item is reported and the others still get flagged.
  const flagAll = async () => {
    setFlagging(true);
    setFlagError('');
    const label = `recheck-${inst.id}`;
    const todo = result.suspect.filter((t) => !(t.labels || []).includes(label));
    const failed = [];
    let done = 0;
    for (const t of todo) {
      try {
        await flagIssue(t.key, inst.id, failedOn, inst.lastPass, t.testDate);
        t.labels = [...(t.labels || []), label];
        done += 1;
      } catch (err) {
        failed.push(`${t.key}: ${err.message || err}`);
      }
    }
    const skipped = result.suspect.length - todo.length;
    setFlagged(`${done} work items got a comment and the label ${label}.`
      + (skipped ? ` ${skipped} were already flagged and were left as they are.` : ''));
    if (failed.length) setFlagError(`Could not flag ${failed.length}: ${failed.join('; ')}`);
    setFlagging(false);
  };

  return (
    <Stack space="space.300">
      {truncated && (
        <SectionMessage appearance="warning" title="Very large space">
          <Text>CalibTrace read the newest 2,000 labelled work items only. Older tests may be missing.</Text>
        </SectionMessage>
      )}
      <Text>An instrument failed its calibration check? Find every test in {projectKey} that used it since it last passed, so those results can be re-checked.</Text>

      <Stack space="space.100">
        <Label labelFor="instrument">Instrument found out of tolerance</Label>
        <Select
          id="instrument"
          options={options}
          placeholder="Choose an instrument"
          onChange={(opt) => { setChosen(opt ? opt.value : null); setResult(null); setFlagged(''); setFlagError(''); setSummaryNote(''); }}
        />
      </Stack>

      {inst && (
        <Stack space="space.200">
          {inst.lastPass
            ? <Text>Last passing calibration: <Strong>{inst.lastPass}</Strong> ({inst.calKey})</Text>
            : (
              <SectionMessage appearance="warning" title="No passing calibration on record">
                <Text>Without a calibration record, every test that used {inst.id} is treated as suspect.</Text>
              </SectionMessage>
            )}
          <Stack space="space.100">
            <Label labelFor="failedOn">Failure found on</Label>
            <DatePicker id="failedOn" value={failedOn} onChange={(v) => { setFailedOn(v || today()); setResult(null); setFlagged(''); setFlagError(''); setSummaryNote(''); }} />
          </Stack>
          {backdated && (
            <SectionMessage appearance="warning" title="Check the failure date">
              <Text>The failure date is earlier than the last passing calibration ({inst.lastPass}). Pick the day the failure was actually found.</Text>
            </SectionMessage>
          )}
          <Inline>
            <Button appearance="primary" isDisabled={backdated} onClick={runTrace}>Trace affected tests</Button>
          </Inline>
        </Stack>
      )}

      {result && (
        <Stack space="space.200">
          {result.suspect.length > 0 && pending === 0 && (
            <SectionMessage appearance="success" title={`All ${result.suspect.length} suspect ${result.suspect.length === 1 ? 'test' : 'tests'} reviewed`}>
              <Text>Every test that used {inst.id} on or after {inst.lastPass || 'an unknown date'} and on or before {failedOn} has a recorded outcome.</Text>
            </SectionMessage>
          )}
          {result.suspect.length
            ? pending > 0 && (
              <SectionMessage
                appearance="warning"
                title={pending === result.suspect.length
                  ? `${pending} ${pending === 1 ? 'test needs' : 'tests need'} re-checking`
                  : `${pending} of ${result.suspect.length} suspect tests still ${pending === 1 ? 'needs' : 'need'} review`}
              >
                <Text>These used {inst.id} on or after {inst.lastPass || 'an unknown date'} and on or before {failedOn}.</Text>
              </SectionMessage>
            )
            : (
              <SectionMessage appearance="success" title="No tests affected">
                <Text>No test used {inst.id} between its last passing calibration and {failedOn}.</Text>
              </SectionMessage>
            )}
          {result.suspect.length > 0 && (
            <Stack space="space.050">
              <Text>
                <Strong>{`${result.suspect.filter((t) => t.disposition).length} / ${result.suspect.length}`}</Strong>
                {' suspect tests reviewed (open each one and record the outcome in its CalibTrace panel)'}
              </Text>
              <ProgressBar
                ariaLabel="Suspect tests reviewed"
                value={result.suspect.filter((t) => t.disposition).length / result.suspect.length}
              />
              <Inline space="space.100" shouldWrap>
                <Button appearance="subtle" isDisabled={refreshing} onClick={refresh}>
                  {refreshing ? 'Refreshing...' : 'Refresh'}
                </Button>
                {inst.calKey && (
                  <Button onClick={postInvestigation}>{`Post investigation summary to ${inst.calKey}`}</Button>
                )}
              </Inline>
              {summaryNote && <SectionMessage appearance="success" title="Summary posted"><Text>{summaryNote}</Text></SectionMessage>}
            </Stack>
          )}
          {result.suspect.length > 0 && <DynamicTable head={headFor(true)} rows={testRows(result.suspect, true, `recheck-${inst.id}`)} />}
          {unflagged > 0 && !flagged && (
            <Inline>
              <Button appearance="warning" isDisabled={flagging} onClick={flagAll}>
                {flagging ? 'Flagging...' : `Flag ${unflagged} ${unflagged === 1 ? 'test' : 'tests'} for re-check`}
              </Button>
            </Inline>
          )}
          {result.suspect.length > 0 && unflagged === 0 && !flagged && (
            <SectionMessage appearance="success" title="Already flagged">
              <Text>All of these tests already carry the label recheck-{inst.id}.</Text>
            </SectionMessage>
          )}
          {flagged && <SectionMessage appearance="success" title="Flagged"><Text>{flagged}</Text></SectionMessage>}
          {flagError && <SectionMessage appearance="error" title="Some work items were not flagged"><Text>{flagError}</Text></SectionMessage>}
          {result.cleared.length > 0 && (
            <Stack space="space.100">
              <Heading as="h4">{`Not affected (${result.cleared.length})`}</Heading>
              <Text>Done before the last passing calibration, or after the failure was found.</Text>
              <DynamicTable head={headFor(false)} rows={testRows(result.cleared, false)} />
            </Stack>
          )}
        </Stack>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
