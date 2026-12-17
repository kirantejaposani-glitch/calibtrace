// CalibTrace panel on each Jira work item.
//
// 1. Set up: say whether this work item is a TEST that used an instrument (and
//    when), or a CALIBRATION RECORD (and when the instrument last passed).
//    No special labels or text to type: pick from a list and a calendar.
// 2. Review: if the space page flagged this test because its instrument was
//    found out of tolerance, a red banner asks for the outcome:
//    Cleared, Retest passed or Quarantined. That closes the audit loop.
import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Button,
  DatePicker,
  Inline,
  Label,
  Lozenge,
  RadioGroup,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Text,
  Textfield,
} from '@forge/react';
import { requestJira, view } from '@forge/bridge';
import {
  CAL_PREFIX,
  DISPOSITIONS,
  PROP_KEY,
  TEST_PREFIX,
  addComment,
  buildInstruments,
  loadIssues,
  setProp,
  today,
} from './lib';

// Instrument IDs are kept simple so they work inside a Jira label.
const cleanId = (v) => String(v || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');

// Reads this work item's labels and its saved CalibTrace data.
async function readIssue(key) {
  const res = await requestJira(`/rest/api/3/issue/${key}?fields=labels&properties=${PROP_KEY}`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Could not read ${key} (${res.status})`);
  const data = await res.json();
  return {
    labels: (data.fields && data.fields.labels) || [],
    prop: (data.properties && data.properties[PROP_KEY]) || {},
  };
}

// Swaps this work item's CalibTrace label: removes any older instrument-/calibration-
// label and adds the one that matches what was just saved, so the space page finds it.
async function syncLabel(key, labels, newLabel) {
  const old = labels.filter((l) => (l.startsWith(TEST_PREFIX) || l.startsWith(CAL_PREFIX)) && l !== newLabel);
  const update = old.map((l) => ({ remove: l }));
  if (!labels.includes(newLabel)) update.push({ add: newLabel });
  if (!update.length) return;
  const res = await requestJira(`/rest/api/3/issue/${key}`, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ update: { labels: update } }),
  });
  if (!res.ok) throw new Error(`Could not update labels (${res.status})`);
}

const Panel = () => {
  const [issueKey, setIssueKey] = useState('');
  const [labels, setLabels] = useState([]);
  const [prop, setPropState] = useState(null);
  const [known, setKnown] = useState([]);
  const [instruments, setInstruments] = useState(null);
  const [projectKey, setProjectKey] = useState('');
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState('');

  // The setup form.
  const [kind, setKind] = useState('test');
  const [picked, setPicked] = useState(null);
  const [newId, setNewId] = useState('');
  const [date, setDate] = useState(today());

  useEffect(() => {
    (async () => {
      try {
        const context = await view.getContext();
        const key = context.extension.issue.key;
        const projectKey = context.extension.project.key;
        setIssueKey(key);
        const issue = await readIssue(key);
        setLabels(issue.labels);
        setPropState(issue.prop);
        // Older work items set up only with labels: start the form from them.
        const fromLabel = issue.labels.find((l) => l.startsWith(TEST_PREFIX) || l.startsWith(CAL_PREFIX));
        const startKind = issue.prop.kind || (fromLabel && fromLabel.startsWith(CAL_PREFIX) ? 'calibration' : 'test');
        const startId = issue.prop.instrument || (fromLabel ? fromLabel.replace(TEST_PREFIX, '').replace(CAL_PREFIX, '') : '');
        setKind(startKind);
        if (startId) setPicked(startId);
        // A work item that is already set up keeps its own date; if it has none,
        // the date stays empty so nobody saves today's date by mistake.
        // A brand-new setup starts at today, the usual case for a new test.
        setDate(issue.prop.testDate || issue.prop.passedOn || ((issue.prop.kind || fromLabel) ? '' : today()));
        setProjectKey(projectKey);
      } catch (err) {
        setError(err.message || String(err));
      }
    })();
  }, []);

  // The instrument list is only needed while the form is open, so the space is
  // read then, not every time someone opens a work item.
  const formOpen = Boolean(prop) && (editing || !(Boolean(prop.kind)
    || labels.some((l) => l.startsWith(TEST_PREFIX) || l.startsWith(CAL_PREFIX))));
  useEffect(() => {
    if (!formOpen || !projectKey || instruments) return;
    (async () => {
      try {
        const { issues } = await loadIssues(projectKey);
        const map = buildInstruments(issues);
        setInstruments(map);
        setKnown(Object.keys(map).sort());
      } catch (err) {
        setError(err.message || String(err));
      }
    })();
  }, [formOpen, projectKey]);

  if (error) return <SectionMessage appearance="error" title="CalibTrace"><Text>{error}</Text></SectionMessage>;
  if (!prop) return <Spinner label="Loading CalibTrace" />;

  const instrument = cleanId(newId) || picked || '';
  const flaggedFor = prop.flaggedFor || (labels.find((l) => l.startsWith('recheck-')) || '').replace('recheck-', '');
  const needsReview = Boolean(flaggedFor) && !prop.disposition;
  const isSetUp = Boolean(prop.kind) || labels.some((l) => l.startsWith(TEST_PREFIX) || l.startsWith(CAL_PREFIX));

  // Warns before a NEW test is linked to an instrument that has open
  // out-of-tolerance flags, or that has no passing calibration on record.
  const chosenInst = instruments && instrument ? instruments[instrument] : null;
  const openFlags = chosenInst
    ? chosenInst.tests.filter((t) => t.key !== issueKey && (t.labels || []).includes(`recheck-${instrument}`) && !t.disposition).length
    : 0;
  const noCalibration = Boolean(instruments) && Boolean(instrument) && kind === 'test' && !(chosenInst && chosenInst.lastPass);

  const save = async () => {
    if (!instrument) return;
    setBusy(true);
    setSaved('');
    try {
      const changes = kind === 'test'
        ? { kind, instrument, testDate: date, passedOn: '' }
        : { kind, instrument, passedOn: date, testDate: '' };
      const value = await setProp(issueKey, changes);
      const label = `${kind === 'test' ? TEST_PREFIX : CAL_PREFIX}${instrument}`;
      await syncLabel(issueKey, labels, label);
      setLabels([...labels.filter((l) => !l.startsWith(TEST_PREFIX) && !l.startsWith(CAL_PREFIX)), label]);
      setPropState(value);
      setEditing(false);
      setSaved('Saved.');
    } catch (err) {
      setError(err.message || String(err));
    }
    setBusy(false);
  };

  // Records the review outcome on a flagged test, with a comment for the audit trail.
  const decide = async (outcome) => {
    setBusy(true);
    try {
      const value = await setProp(issueKey, { disposition: outcome, dispositionOn: today() });
      await addComment(issueKey, `CalibTrace review: ${DISPOSITIONS[outcome]} (instrument ${flaggedFor}, decided on ${today()}).`);
      setPropState(value);
    } catch (err) {
      setError(err.message || String(err));
    }
    setBusy(false);
  };

  const options = known.map((id) => ({ label: id, value: id }));

  return (
    <Stack space="space.200">
      {needsReview && (
        <SectionMessage appearance="error" title={`Out of tolerance: review required`}>
          <Text>Instrument <Strong>{flaggedFor}</Strong> was found out of tolerance{prop.failedOn ? ` on ${prop.failedOn}` : ''}. Re-check this result and record the outcome.</Text>
          {/* The buttons wrap onto a new line when the panel is narrow. */}
          <Inline space="space.100" shouldWrap>
            <Button isDisabled={busy} onClick={() => decide('cleared')}>Cleared: no impact</Button>
            <Button isDisabled={busy} onClick={() => decide('retest-passed')}>Retest passed</Button>
            <Button isDisabled={busy} appearance="danger" onClick={() => decide('quarantined')}>Quarantine</Button>
          </Inline>
        </SectionMessage>
      )}
      {flaggedFor && prop.disposition && (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text>Review outcome:</Text>
          <Lozenge appearance={prop.disposition === 'quarantined' ? 'removed' : 'success'}>{DISPOSITIONS[prop.disposition]}</Lozenge>
          {prop.dispositionOn && <Text>{`on ${prop.dispositionOn}`}</Text>}
        </Inline>
      )}

      {isSetUp && !editing && (
        <Inline space="space.100" alignBlock="center">
          <Text>
            {(prop.kind || kind) === 'calibration' ? 'Calibration record for ' : 'Test using '}
            <Strong>{prop.instrument || picked}</Strong>
            {(prop.testDate || prop.passedOn) ? ` (${prop.kind === 'calibration' ? 'passed on' : 'tested on'} ${prop.testDate || prop.passedOn})` : ''}
          </Text>
          <Button appearance="subtle" onClick={() => setEditing(true)}>Edit</Button>
        </Inline>
      )}
      {saved && !editing && <Text>{saved}</Text>}

      {(!isSetUp || editing) && (
        <Stack space="space.150">
          <RadioGroup
            name="kind"
            value={kind}
            onChange={(e) => setKind(e.target.value)}
            options={[
              { name: 'kind', value: 'test', label: 'This is a test that used an instrument' },
              { name: 'kind', value: 'calibration', label: 'This is a calibration record' },
            ]}
          />
          <Stack space="space.050">
            <Label labelFor="ct-instrument">Instrument</Label>
            {options.length > 0 && (
              <Select
                id="ct-instrument"
                options={options}
                value={picked ? { label: picked, value: picked } : null}
                placeholder="Choose an instrument"
                onChange={(opt) => { setPicked(opt ? opt.value : null); setNewId(''); }}
              />
            )}
            <Textfield
              id="ct-new-instrument"
              placeholder={options.length ? 'Or type a new instrument ID, e.g. PG-14' : 'Instrument ID, e.g. PG-12'}
              value={newId}
              onChange={(e) => setNewId(e.target.value)}
            />
          </Stack>
          {kind === 'test' && openFlags > 0 && (
            <SectionMessage appearance="error" title={`${instrument} is under out-of-tolerance review`}>
              <Text>{`${openFlags} earlier ${openFlags === 1 ? 'test is' : 'tests are'} still waiting for review because ${instrument} failed calibration. Check the instrument has been re-calibrated before using it.`}</Text>
            </SectionMessage>
          )}
          {noCalibration && openFlags === 0 && (
            <SectionMessage appearance="warning" title={`No passing calibration on record for ${instrument}`}>
              <Text>Add a calibration record for this instrument, so CalibTrace can tell which tests are safe if it ever fails.</Text>
            </SectionMessage>
          )}
          <Stack space="space.050">
            <Label labelFor="ct-date">{kind === 'test' ? 'Test date' : 'Calibration passed on'}</Label>
            <DatePicker id="ct-date" value={date} onChange={(v) => setDate(v || '')} />
            {!date && <Text>Pick the date before saving.</Text>}
          </Stack>
          <Inline space="space.100">
            <Button appearance="primary" isDisabled={busy || !instrument || !date} onClick={save}>
              {busy ? 'Saving...' : 'Save'}
            </Button>
            {editing && <Button appearance="subtle" onClick={() => setEditing(false)}>Cancel</Button>}
          </Inline>
        </Stack>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <Panel />
  </React.StrictMode>
);
