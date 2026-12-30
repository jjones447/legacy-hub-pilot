// No browser persistence, analytics, sharing, HTML interpretation or automatic write retries.
const endpoint = '/api/portal/journal';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const bytes = text => new TextEncoder().encode(text).length;
function metadata(row) {
  return typeof row?.id === 'string' && uuid.test(row.id) &&
    Number.isSafeInteger(row.revision) && row.revision > 0 &&
    typeof row.created_at === 'string' && Number.isFinite(Date.parse(row.created_at)) &&
    typeof row.updated_at === 'string' && Number.isFinite(Date.parse(row.updated_at));
}
function page(value) {
  return Array.isArray(value?.entries) && value.entries.length <= 20 &&
    value.entries.every(metadata) && (value.next === null ||
      (value.entries.length === 20 && value.next === value.entries.at(-1).id));
}

export function bindPrivateJournal(win) {
  const doc = win.document;
  const find = id => doc.getElementById(id);
  const root = find('privateJournal'), logout = find('portalLogoutBtn');
  if (!root || !logout || win.location.origin !== 'https://customer-test.legacy-hub-5qo.pages.dev') return;
  const el = name => find('journal'+name);
  const input = el('Text'), status = el('Status'), entries = el('Entries');
  const buttons = () => root.querySelectorAll('button');
  let epoch = 0, owner, proof, selected, original, next, question, busy, uncertain, stopped;
  let pendingWrite = null;
  const seen = new Set();
  const valid = () => !stopped && !!proof && !!owner && owner === win.portalFunctionalOwner && !logout.disabled;
  function controls() {
    const size = bytes(input.value);
    const fits = size <= 8192 && bytes(JSON.stringify(input.value)) <= 16384;
    const nonempty = /[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u.test(input.value);
    el('Size').textContent = fits ? size + ' of 8,192 bytes used' : 'Entry too long. Shorten it to save.';
    input.readOnly = !!(busy || question || uncertain);
    for (const button of buttons()) {
      const answering = el('Confirm').contains(button);
      button.disabled = !!busy || (!!question !== answering);
    }
    el('Save').disabled ||= !!uncertain || !fits || !nonempty || input.value === original;
    el('Delete').disabled ||= !!uncertain || !selected;
    root.setAttribute('aria-busy',String(!!busy));
  }
  function clearEditor() {
    input.value = original = '';
    selected = question = null;
    uncertain = false;
    el('Editor').hidden = el('Confirm').hidden = true;
    el('List').hidden = false;
  }
  function invalidate() {
    ++epoch;
    root.hidden = true;
    owner = proof = next = pendingWrite = null;
    busy = false;
    clearEditor();
    entries.replaceChildren();
    seen.clear();
    status.textContent = '';
    controls();
  }
  async function request(path,method='GET',text) {
    const headers = {Accept:'application/json','X-Journal-Session':proof};
    if (text !== undefined) headers['Content-Type'] = 'application/json';
    if (method === 'PUT' || method === 'DELETE') headers['If-Match'] = '"'+selected.revision+'"';
    const response = await win.fetch(endpoint+path,{
      method,headers,body:JSON.stringify(text),credentials:'same-origin',
      cache:'no-store',mode:'same-origin',redirect:'error',referrerPolicy:'no-referrer',
    });
    if (response.redirected || response.status !== (method === 'POST' ? 201 : 200))
      throw new Error(String(response.status));
    return response.json();
  }
  function list(result,append) {
    if (!page(result)) throw Error('invalid');
    if (!append) {
      entries.replaceChildren();
      seen.clear();
    }
    for (const item of result.entries) {
      if (seen.has(item.id)) throw Error('invalid');
      seen.add(item.id);
      const li = doc.createElement('li'), button = doc.createElement('button');
      button.type = 'button';
      button.textContent = new Date(item.created_at).toLocaleString(undefined,
        {dateStyle:'medium',timeStyle:'short'}) + ' · Entry ' + seen.size;
      const id = item.id;
      button.onclick = () => run(async () => {
        const row = await request('/'+id);
        if (!metadata(row) || row.id !== id || typeof row.text !== 'string') throw Error('invalid');
        return () => edit(row);
      });
      li.append(button);
      entries.append(li);
    }
    next = result.next;
    el('More').hidden = !next;
    el('Empty').hidden = !!seen.size;
  }
  function edit(item) {
    clearEditor();
    selected = item ? {id:item.id,revision:item.revision} : null;
    input.value = original = item?.text ?? '';
    el('Label').textContent = item ? 'Edit entry' : 'New entry';
    el('Delete').hidden = !item;
    el('Editor').hidden = false;
    el('List').hidden = true;
    status.textContent = '';
    controls();
    input.focus();
  }
  // Only the current operation may expose a result. Losing focus during a write
  // requires reconciliation, never a replay with a new session.
  async function run(task,write=false) {
    if (busy || !valid() || doc.visibilityState === 'hidden') return;
    const token = ++epoch;
    busy = write ? 'write' : 'read';
    controls();
    status.textContent = write ? 'Saving changes…' : 'Loading journal…';
    try {
      const show = await task(token);
      if (token !== epoch) return;
      if (!valid() || doc.visibilityState === 'hidden') return invalidate();
      busy = false;
      status.textContent = '';
      show();
      root.hidden = false;
    } catch (err) {
      if (token !== epoch) return;
      if (!valid() || root.hidden || ['401','403'].includes(err.message)) return invalidate();
      busy = false;
      if (write) {
        uncertain = true;
        status.textContent = 'Change unconfirmed. Return to entries and check before trying again.';
      } else {
        status.textContent = 'Could not open this entry. Refresh the portal to check your journal.';
      }
      status.focus();
    } finally {
      if (token === epoch) controls();
    }
  }
  function reload(message='') {
    return run(async () => {
      const result = await request('');
      return () => {
        clearEditor();
        list(result,false);
        status.textContent = message;
        if (message) status.focus();
      };
    });
  }
  function ask(action) {
    question = action;
    el('Confirm').hidden = false;
    el('Question').textContent = action === 'delete'
      ? 'Delete this entry from your journal? This cannot be undone here.'
      : 'Leave without saving your changes?';
    el('Yes').textContent = action === 'delete' ? 'Yes, delete' : 'Discard changes';
    controls();
    el('Keep').focus();
  }
  function write(remove) {
    if (busy || uncertain || !valid()) return;
    question = null;
    el('Confirm').hidden = true;
    const operation = run(async token => {
      const prior = selected;
      const result = await request(prior ? '/'+prior.id : '',remove ? 'DELETE' : prior ? 'PUT' : 'POST',
        remove ? undefined : input.value);
      if (remove ? result?.deleted !== true : !metadata(result) ||
          result.revision !== (prior?.revision ?? 0)+1 || (prior && result.id !== prior.id)) throw Error('invalid');
      if (token !== epoch || !valid()) return;
      const refreshed = await request('');
      return () => {
        list(refreshed,false);
        clearEditor();
        status.textContent = remove ? 'Entry deleted.' : 'Entry saved.';
        status.focus();
      };
    },true);
    pendingWrite = operation;
    return operation.finally(() => {
      if (pendingWrite === operation) pendingWrite = null;
    });
  }
  el('New').onclick = () => { if (valid() && !busy) edit(); };
  el('More').onclick = () => run(async () => {
    const result = await request('?before='+next);
    return () => list(result,true);
  });
  input.oninput = controls;
  el('Cancel').onclick = () => input.value !== original && !uncertain ? ask('cancel') : reload();
  el('Save').onclick = () => write(false);
  el('Delete').onclick = () => ask('delete');
  el('Keep').onclick = () => {
    question = null;
    el('Confirm').hidden = true;
    controls();
    input.focus();
  };
  el('Yes').onclick = () => question === 'delete' ? write(true) : reload();
  function conceal() {
    ++epoch;
    root.hidden = true;
    if (busy === 'write') uncertain = true;
    busy = false;
  }
  async function recheck() {
    if (!proof) return;
    conceal();
    if (!valid()) return invalidate();
    // An early list response can omit a create still in flight. Only the last
    // focus event for this login may reconcile it, after the write settles.
    if (pendingWrite) {
      const token = epoch;
      await pendingWrite;
      if (epoch !== token) return;
      if (!valid()) return invalidate();
    }
    if (doc.visibilityState === 'hidden') return;
    return run(async () => {
      const prior = selected;
      const result = await request(prior ? '/'+prior.id : '');
      if (prior ? !metadata(result) || result.id !== prior.id : !page(result)) throw Error('invalid');
      return () => {
        if (prior && result.revision !== prior.revision) uncertain = true;
        if (el('Editor').hidden) list(result,false);
        if (uncertain) status.textContent = 'Change unconfirmed. Return to entries and check before trying again.';
      };
    });
  }
  // History navigation can resume a document without running the portal startup.
  // Discard its editor and credentials. Wait for an in-flight save before reloading.
  let historyWrite;
  function hide() {
    historyWrite = pendingWrite || historyWrite;
    invalidate();
  }
  async function restore(event) {
    if (!event.persisted || stopped) return;
    invalidate();
    const expected = win.portalFunctionalOwner;
    if (!expected || logout.disabled) return;
    const token = epoch;
    const current = () => token === epoch && !stopped && !logout.disabled &&
      expected === win.portalFunctionalOwner;
    try {
      if (historyWrite) {
        await historyWrite;
        if (!current()) return;
        historyWrite = null;
      }
      const response = await win.fetch('/api/portal/me',{
        credentials:'same-origin', mode:'same-origin', cache:'no-store', redirect:'error',
        referrerPolicy:'no-referrer', headers:{Accept:'application/json'}
      });
      if (!current() || response.status !== 200 || response.redirected) return;
      const me = await response.json();
      if (!current() || me?.ok !== true || me.profile?.id !== expected) return;
      await win.portalJournalRefresh(me.journal_session);
    } catch {
      if (current()) invalidate();
    }
  }
  win.portalJournalRefresh = value => {
    if (pendingWrite && value === proof && valid()) return recheck();
    invalidate();
    if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) return;
    owner = win.portalFunctionalOwner;
    proof = value;
    if (!valid()) return invalidate();
    return reload();
  };
  win.portalJournalInvalidate = invalidate;
  // Capture before the shared portal pagehide listener clears pendingWrite.
  win.addEventListener('pagehide',hide,true);
  win.addEventListener('pageshow',restore);
  win.addEventListener('blur',conceal);
  win.addEventListener('focus',recheck);
  doc.addEventListener('visibilitychange',recheck);
  invalidate();
  return () => {
    stopped = true;
    invalidate();
    win.removeEventListener('pagehide',hide,true);
    win.removeEventListener('pageshow',restore);
    win.removeEventListener('blur',conceal);
    win.removeEventListener('focus',recheck);
    doc.removeEventListener('visibilitychange',recheck);
    delete win.portalJournalRefresh;
    delete win.portalJournalInvalidate;
  };
}

if (typeof window !== 'undefined') bindPrivateJournal(window);
