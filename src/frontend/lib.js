// Shared CalibTrace logic, used by the space page (index.jsx) and the
// work item panel (panel.jsx). No UI here: only reading and writing Jira data.
import { requestJira } from '@forge/bridge';

// Where the panel saves its data on each work item (a Jira issue property).
export const PROP_KEY = 'calibtrace';

// What each review outcome is called on screen.
export const DISPOSITIONS = {
  cleared: 'Cleared: no impact',
  'retest-passed': 'Retest passed',
  quarantined: 'Quarantined',
};

export const TEST_PREFIX = 'instrument-';
export const CAL_PREFIX = 'calibration-';
export const DATE_RE = /(\d{4}-\d{2}-\d{2})/;

// Today as YYYY-MM-DD in the user's own time zone.
export function today() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Jira returns descriptions as a tree (Atlassian Document Format).
// This walks the tree and joins all the text pieces into one plain string.
export function adfToText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  const own = node.text || '';
  const children = Array.isArray(node.content) ? node.content.map(adfToText).join(' ') : '';
  return `${own} ${children}`.trim();
}

// The YYYY-MM-DD date that comes right after a phrase, or '' if there is none.
// We only look a little way past the phrase, so a later date in the same text
// (for example "Next due 2027-05-25") is never mistaken for it.
export function dateAfter(text, phrase) {
  const at = text.toLowerCase().indexOf(phrase);
  if (at < 0) return '';
  const found = text.slice(at, at + phrase.length + 40).match(DATE_RE);
  return found ? found[1] : '';
}

// Reads the labelled work items in the space (100 at a time, newest first) with
// the fields we need. Unlabelled items can never be tests or calibration records,
// so they are skipped. Returns the items and whether we stopped before the end.
export async function loadIssues(projectKey) {
  const jql = `project = "${projectKey}" AND labels is not EMPTY ORDER BY key DESC`;
  const fields = 'summary,labels,description,status';
  const properties = PROP_KEY;
  const issues = [];
  let token = '';
  let truncated = false;
  for (let page = 0; page < 20; page += 1) {
    const params = new URLSearchParams({ jql, fields, properties, maxResults: '100' });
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
// Data entered in the CalibTrace panel (saved as an issue property) wins; older
// items that only have labels and dates written in the description still work.
export function buildInstruments(issues) {
  const map = {};
  const get = (id) => {
    if (!map[id]) map[id] = { id, lastPass: '', calKey: '', tests: [] };
    return map[id];
  };
  issues.forEach((issue) => {
    const f = issue.fields || {};
    const labels = f.labels || [];
    const text = adfToText(f.description);
    const prop = (issue.properties && issue.properties[PROP_KEY]) || {};

    // Calibration records.
    const calIds = new Set(labels.filter((l) => l.startsWith(CAL_PREFIX)).map((l) => l.slice(CAL_PREFIX.length)));
    if (prop.kind === 'calibration' && prop.instrument) calIds.add(prop.instrument);
    calIds.forEach((id) => {
      const inst = get(id);
      const passed = (prop.kind === 'calibration' && prop.passedOn) || dateAfter(text, 'last passed calibration');
      // Keep the most recent passing date if there are several records.
      if (passed && passed > inst.lastPass) {
        inst.lastPass = passed;
        inst.calKey = issue.key;
      }
    });

    // Tests.
    const testIds = new Set(labels.filter((l) => l.startsWith(TEST_PREFIX)).map((l) => l.slice(TEST_PREFIX.length)));
    if (prop.kind === 'test' && prop.instrument) testIds.add(prop.instrument);
    testIds.forEach((id) => {
      get(id).tests.push({
        key: issue.key,
        summary: f.summary || '',
        testDate: (prop.kind === 'test' && prop.testDate) || dateAfter(text, 'test date'),
        status: (f.status && f.status.name) || '',
        // 'done' means the result was already accepted or released.
        done: Boolean(f.status && f.status.statusCategory && f.status.statusCategory.key === 'done'),
        labels,
        disposition: prop.disposition || '',
      });
    });
  });
  return map;
}

// Splits an instrument's tests into "suspect" (need re-checking) and "cleared".
// A test is suspect when it was done on or after the last passing calibration
// and on or before the day the failure was found. A test with no date is
// treated as suspect, because we cannot prove it is safe.
export function trace(inst, failedOn) {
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
export function adfComment(text) {
  return { body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } };
}

// ---------- The CalibTrace issue property (data saved per work item) ----------

export async function getProp(key) {
  const res = await requestJira(`/rest/api/3/issue/${key}/properties/${PROP_KEY}`, {
    headers: { Accept: 'application/json' },
  });
  if (res.status === 404) return {};
  if (!res.ok) throw new Error(`Could not read CalibTrace data on ${key} (${res.status})`);
  const data = await res.json();
  return data.value || {};
}

// Merges changes into the saved data, keeping everything else as it was.
export async function setProp(key, changes) {
  const value = { ...(await getProp(key)), ...changes };
  const res = await requestJira(`/rest/api/3/issue/${key}/properties/${PROP_KEY}`, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
  if (!res.ok) throw new Error(`Could not save CalibTrace data on ${key} (${res.status})`);
  return value;
}

export async function addComment(key, text) {
  const res = await requestJira(`/rest/api/3/issue/${key}/comment`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(adfComment(text)),
  });
  if (!res.ok) throw new Error(`could not add the comment (${res.status})`);
}

export async function flagIssue(key, instrumentId, failedOn, lastPass, testDate) {
  // The reason depends on what we know: no calibration record, no test date,
  // or a test done on or after the last passing calibration.
  let reason = `This test was done on or after its last passing calibration (${lastPass}),`;
  if (!lastPass) reason = 'There is no passing calibration on record for this instrument,';
  else if (!testDate) reason = `This test has no recorded test date, so it cannot be shown to be before the last passing calibration (${lastPass}),`;
  const note = `CalibTrace: instrument ${instrumentId} was found out of tolerance on ${failedOn}. `
    + `${reason} so its result needs to be re-checked.`;
  // Label first: the label is how we know an item was already flagged, so if the
  // comment then fails, pressing the button again will not post a second comment.
  const label = await requestJira(`/rest/api/3/issue/${key}`, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ update: { labels: [{ add: `recheck-${instrumentId}` }] } }),
  });
  if (!label.ok) throw new Error(`could not add the label (${label.status})`);
  // Remember the flag on the work item, so its CalibTrace panel can show it.
  await setProp(key, { flaggedFor: instrumentId, failedOn, disposition: '' });
  const comment = await requestJira(`/rest/api/3/issue/${key}/comment`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(adfComment(note)),
  });
  if (!comment.ok) throw new Error(`labelled, but could not add the comment (${comment.status})`);
}

// ---------- Sample data, so anyone can try CalibTrace on an empty space ----------

// A date N days before today, as YYYY-MM-DD.
export function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function adfDoc(text) {
  return { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

// Picks the issue type to create sample items with: "Task" if the space has it,
// otherwise the first standard (non sub-task) type.
export async function pickIssueType(projectKey) {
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

// Moves a work item to the first status in the "Done" category, if its workflow
// allows it directly. Workflows differ between sites, so this never throws.
async function moveToDone(key) {
  try {
    const res = await requestJira(`/rest/api/3/issue/${key}/transitions`, { headers: { Accept: 'application/json' } });
    if (!res.ok) return false;
    const data = await res.json();
    const t = (data.transitions || []).find((x) => x.to && x.to.statusCategory && x.to.statusCategory.key === 'done');
    if (!t) return false;
    const move = await requestJira(`/rest/api/3/issue/${key}/transitions`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ transition: { id: t.id } }),
    });
    return move.ok;
  } catch (err) {
    return false;
  }
}

// Creates one work item. If the space's create screen does not allow labels
// (some company-managed spaces), it creates without them and adds the label after.
async function createItem(projectKey, typeId, summary, text, label) {
  const post = (fields) => requestJira('/rest/api/3/issue', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  const base = { project: { key: projectKey }, issuetype: { id: typeId }, summary, description: adfDoc(text) };
  let res = await post({ ...base, labels: [label] });
  let needLabel = false;
  if (res.status === 400) {
    res = await post(base);
    needLabel = true;
  }
  if (!res.ok) throw new Error(`Could not create "${summary}" (${res.status}). Try a Jira Software space (Kanban or Scrum template).`);
  const { key } = await res.json();
  if (needLabel) {
    const lab = await requestJira(`/rest/api/3/issue/${key}`, {
      method: 'PUT',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ update: { labels: [{ add: label }] } }),
    });
    if (!lab.ok) throw new Error(`Created ${key} but could not add its label (${lab.status}).`);
  }
  return key;
}

// One calibration record and four tests for a sample pressure gauge "PG-90":
// one test before its last passing calibration (safe), two after it (suspect,
// one of them already Done = released) and one with no test date (suspect,
// because it cannot be proved safe). Each item also gets the CalibTrace data
// its panel uses, exactly as if it had been set up in the panel.
export async function createSampleData(projectKey) {
  const typeId = await pickIssueType(projectKey);
  const items = [
    { summary: 'Calibration record - PG-90', text: `PG-90 last passed calibration on ${daysAgo(30)}.`, label: 'calibration-PG-90',
      prop: { kind: 'calibration', instrument: 'PG-90', passedOn: daysAgo(30), testDate: '' } },
    { summary: 'Sample test - Batch A', text: `Instrument used: PG-90. Test date: ${daysAgo(45)}. Result: Pass.`, label: 'instrument-PG-90',
      prop: { kind: 'test', instrument: 'PG-90', testDate: daysAgo(45), passedOn: '' } },
    { summary: 'Sample test - Batch B (shipped)', text: `Instrument used: PG-90. Test date: ${daysAgo(20)}. Result: Pass. Shipped to customer.`, label: 'instrument-PG-90',
      prop: { kind: 'test', instrument: 'PG-90', testDate: daysAgo(20), passedOn: '' }, done: true },
    { summary: 'Sample test - Batch C', text: `Instrument used: PG-90. Test date: ${daysAgo(5)}. Result: Pass.`, label: 'instrument-PG-90',
      prop: { kind: 'test', instrument: 'PG-90', testDate: daysAgo(5), passedOn: '' } },
    { summary: 'Sample test - Batch D', text: 'Instrument used: PG-90. Result: Pass. (No test date recorded.)', label: 'instrument-PG-90',
      prop: { kind: 'test', instrument: 'PG-90', testDate: '', passedOn: '' } },
  ];
  for (const item of items) {
    const key = await createItem(projectKey, typeId, item.summary, item.text, item.label);
    await setProp(key, item.prop);
    if (item.done) await moveToDone(key);
  }
}

// A comment made of several lines (Atlassian Document Format).
export function adfLines(lines) {
  const content = [];
  lines.forEach((line, i) => {
    if (i) content.push({ type: 'hardBreak' });
    content.push({ type: 'text', text: line || ' ' });
  });
  return { body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content }] } };
}

// Posts the out-of-tolerance investigation summary on the calibration record,
// so the whole investigation is recorded in one place for audits.
export async function postSummary(calKey, lines) {
  const res = await requestJira(`/rest/api/3/issue/${calKey}/comment`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(adfLines(lines)),
  });
  if (!res.ok) throw new Error(`Could not post the summary on ${calKey} (${res.status})`);
}
