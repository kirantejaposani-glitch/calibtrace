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
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Text,
} from '@forge/react';
import { requestJira, view } from '@forge/bridge';

const TEST_PREFIX = 'instrument-';
const CAL_PREFIX = 'calibration-';
const DATE_RE = /(\d{4}-\d{2}-\d{2})/;

// Today as YYYY-MM-DD in the user's own time zone.
function today() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Jira returns descriptions as a tree (Atlassian Document Format).
// This walks the tree and joins all the text pieces into one plain string.
function adfToText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  const own = node.text || '';
  const children = Array.isArray(node.content) ? node.content.map(adfToText).join(' ') : '';
  return `${own} ${children}`.trim();
}

// The YYYY-MM-DD date that comes right after a phrase, or '' if there is none.
// We only look a little way past the phrase, so a later date in the same text
// (for example "Next due 2027-05-25") is never mistaken for it.
function dateAfter(text, phrase) {
  const at = text.toLowerCase().indexOf(phrase);
  if (at < 0) return '';
  const found = text.slice(at, at + phrase.length + 40).match(DATE_RE);
  return found ? found[1] : '';
}

// Reads the labelled work items in the space (100 at a time, newest first) with
// the fields we need. Unlabelled items can never be tests or calibration records,
// so they are skipped. Returns the items and whether we stopped before the end.
async function loadIssues(projectKey) {
  const jql = `project = "${projectKey}" AND labels is not EMPTY ORDER BY key DESC`;
  const fields = 'summary,labels,description,status';
  const issues = [];
  let token = '';
  let truncated = false;
  for (let page = 0; page < 20; page += 1) {
    const params = new URLSearchParams({ jql, fields, maxResults: '100' });
    if (token) params.set('nextPageToken', token);
    const res = await requestJira(`/rest/api/3/search/jql?${params.toString()}`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`Jira search failed (${res.status})`);
    const data = await res.json();
    issues.push(...(data.issues || []));
    if (data.isLast || !data.nextPageToken) break;
    token = data.nextPageToken;
    if (page === 19) truncated = true;
  }
  return { issues, truncated };
}

// Turns raw work items into: instruments -> { lastPass, calKey, tests[] }.
function buildInstruments(issues) {
  const map = {};
  const get = (id) => {
    if (!map[id]) map[id] = { id, lastPass: '', calKey: '', tests: [] };
    return map[id];
  };
  issues.forEach((issue) => {
    const f = issue.fields || {};
    const labels = f.labels || [];
    const text = adfToText(f.description);
    labels.forEach((label) => {
      if (label.startsWith(CAL_PREFIX)) {
        const inst = get(label.slice(CAL_PREFIX.length));
        const passed = dateAfter(text, 'last passed calibration');
        // Keep the most recent passing date if there are several records.
        if (passed && passed > inst.lastPass) {
          inst.lastPass = passed;
          inst.calKey = issue.key;
        }
      }
      if (label.startsWith(TEST_PREFIX)) {
        get(label.slice(TEST_PREFIX.length)).tests.push({
          key: issue.key,
          summary: f.summary || '',
          testDate: dateAfter(text, 'test date'),
          status: (f.status && f.status.name) || '',
          // 'done' means the result was already accepted or released.
          done: Boolean(f.status && f.status.statusCategory && f.status.statusCategory.key === 'done'),
          labels,
        });
      }
    });
  });
  return map;
}

// Splits an instrument's tests into "suspect" (need re-checking) and "cleared".
// A test is suspect when it was done on or after the last passing calibration
// and on or before the day the failure was found. A test with no date is
// treated as suspect, because we cannot prove it is safe.
function trace(inst, failedOn) {
  const suspect = [];
  const cleared = [];
  inst.tests.forEach((t) => {
    const afterPass = !inst.lastPass || !t.testDate || t.testDate >= inst.lastPass;
    const beforeFail = !t.testDate || t.testDate <= failedOn;
    if (afterPass && beforeFail) suspect.push(t);
    else cleared.push(t);
  });
  // Most urgent first: results already released (Done), then the newest tests.
  suspect.sort((x, y) => (Number(y.done) - Number(x.done)) || String(y.testDate).localeCompare(String(x.testDate)));
  return { suspect, cleared };
}

// A one-paragraph comment in Atlassian Document Format.
function adfComment(text) {
  return { body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } };
}

async function flagIssue(key, instrumentId, failedOn, lastPass) {
  const note = `CalibTrace: instrument ${instrumentId} was found out of tolerance on ${failedOn}. `
    + `This test was done on or after its last passing calibration${lastPass ? ` (${lastPass})` : ''}, `
    + 'so its result needs to be re-checked.';
  // Label first: the label is how we know an item was already flagged, so if the
  // comment then fails, pressing the button again will not post a second comment.
  const label = await requestJira(`/rest/api/3/issue/${key}`, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ update: { labels: [{ add: `recheck-${instrumentId}` }] } }),
  });
  if (!label.ok) throw new Error(`could not add the label (${label.status})`);
  const comment = await requestJira(`/rest/api/3/issue/${key}/comment`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(adfComment(note)),
  });
  if (!comment.ok) throw new Error(`labelled, but could not add the comment (${comment.status})`);
}

// ---------- Sample data, so anyone can try CalibTrace on an empty space ----------

// A date N days before today, as YYYY-MM-DD.
function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function adfDoc(text) {
  return { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

// Picks the issue type to create sample items with: "Task" if the space has it,
// otherwise the first standard (non sub-task) type.
async function pickIssueType(projectKey) {
  const res = await requestJira(`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Could not read work types (${res.status})`);
  const data = await res.json();
  const types = (data.issueTypes || data.values || []).filter((t) => !t.subtask);
  const task = types.find((t) => String(t.name).toLowerCase() === 'task');
  const chosen = task || types[0];
  if (!chosen) throw new Error('This space has no work type that CalibTrace can use.');
  return chosen.id;
}

// One calibration record and four tests for a sample pressure gauge "PG-90":
// one test before its last passing calibration (safe), two after it (suspect)
// and one with no test date (suspect, because it cannot be proved safe).
async function createSampleData(projectKey) {
  const typeId = await pickIssueType(projectKey);
  const items = [
    ['Calibration record - PG-90', `PG-90 last passed calibration on ${daysAgo(30)}.`, 'calibration-PG-90'],
    ['Sample test - Batch A', `Instrument used: PG-90. Test date: ${daysAgo(45)}. Result: Pass.`, 'instrument-PG-90'],
    ['Sample test - Batch B', `Instrument used: PG-90. Test date: ${daysAgo(20)}. Result: Pass.`, 'instrument-PG-90'],
    ['Sample test - Batch C', `Instrument used: PG-90. Test date: ${daysAgo(5)}. Result: Pass.`, 'instrument-PG-90'],
    ['Sample test - Batch D', 'Instrument used: PG-90. Result: Pass. (No test date recorded.)', 'instrument-PG-90'],
  ];
  for (const [summary, text, label] of items) {
    const res = await requestJira('/rest/api/3/issue', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          project: { key: projectKey },
          issuetype: { id: typeId },
          summary,
          description: adfDoc(text),
          labels: [label],
        },
      }),
    });
    if (!res.ok) throw new Error(`Could not create "${summary}" (${res.status})`);
  }
}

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
          {t.done
            ? <Lozenge appearance="removed">Released: high risk</Lozenge>
            : <Lozenge appearance="moved">Still in lab</Lozenge>}
          {(t.labels || []).includes(flagLabel) && <Lozenge appearance="success">Flagged</Lozenge>}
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

  // Reads the space's labelled work items and builds the instrument list.
  const reload = async (key) => {
    const { issues, truncated: cut } = await loadIssues(key);
    setTruncated(cut);
    setInstruments(buildInstruments(issues));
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
  const addSampleData = async () => {
    setCreating(true);
    try {
      await createSampleData(projectKey);
      await reload(projectKey);
    } catch (err) {
      setError(err.message || String(err));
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
          <Text>Label test work items with instrument-ID (for example instrument-PG-12) and put "Test date: YYYY-MM-DD" in their description. Label calibration records with calibration-ID and write "last passed calibration on YYYY-MM-DD".</Text>
          <Text>Just trying CalibTrace? Add a sample instrument (PG-90) with one calibration record and four tests.</Text>
        </SectionMessage>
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

  // How many suspect tests still need flagging (the rest were flagged before).
  const unflagged = result && inst
    ? result.suspect.filter((t) => !(t.labels || []).includes(`recheck-${inst.id}`)).length
    : 0;

  const runTrace = () => {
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
        await flagIssue(t.key, inst.id, failedOn, inst.lastPass);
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
          onChange={(opt) => { setChosen(opt ? opt.value : null); setResult(null); setFlagged(''); }}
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
            <DatePicker id="failedOn" value={failedOn} onChange={(v) => { setFailedOn(v || today()); setResult(null); }} />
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
          {result.suspect.length
            ? (
              <SectionMessage appearance="warning" title={`${result.suspect.length} tests need re-checking`}>
                <Text>These used {inst.id} on or after {inst.lastPass || 'an unknown date'} and on or before {failedOn}.</Text>
              </SectionMessage>
            )
            : (
              <SectionMessage appearance="success" title="No tests affected">
                <Text>No test used {inst.id} between its last passing calibration and {failedOn}.</Text>
              </SectionMessage>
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
