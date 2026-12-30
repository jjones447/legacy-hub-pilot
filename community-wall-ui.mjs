// #174. The verified page session owns start/reset/dispose.
// Follow portal-support-transport.mjs for same-origin, uncached cookie requests.
// Wall writes additionally require a proof bound to this session and role.
const centralTime = new Intl.DateTimeFormat('en-US', {
  timeZone:'America/Chicago', month:'short', day:'numeric', year:'numeric',
  hour:'numeric', minute:'2-digit', timeZoneName:'short',
});

function wallTransport(win, staff) {
  const path = staff ? '/api/staff/community-wall' : '/api/portal/community-wall';
  return async ({before, afterReport, reviewHidden, reviewPosts, command, proof}) => {
    const query = new URLSearchParams();
    if (staff && reviewPosts) query.set('reviewPosts', '1');
    if (before) query.set('before', before);
    if (staff && afterReport) query.set('afterReport', afterReport);
    if (staff && reviewHidden) query.set('reviewHidden', reviewHidden);
    const headers = {Accept:'application/json'};
    const options = {method:'GET', credentials:'same-origin', mode:'same-origin',
      cache:'no-store', redirect:'manual', referrerPolicy:'strict-origin', headers};
    if (command) {
      if (!proof || query.size) throw Error('invalid wall request');
      options.method = 'POST';
      headers['Content-Type'] = 'application/json';
      headers['X-Wall-Session'] = proof;
      options.body = JSON.stringify(command);
    }
    const response = await win.fetch(query.size ? path + '?' + query : path, options);
    // A login page or redirect must clear the previous account's display.
    if (response.type === 'opaqueredirect' || response.redirected ||
        (response.status >= 300 && response.status < 400) ||
        [401,403,404].includes(response.status)) return {ok:false, status:403};
    if (response.status >= 500) throw Error('unavailable');
    if (response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return {ok:false, status:403};
    }
    const result = await response.json();
    if (result?.ok !== response.ok) throw Error('invalid response');
    if (command && response.ok) {
      // A successful page read cannot acknowledge a write. Keep the draft and
      // retry ID until the handler confirms creation (201) or replay (200).
      const keys = Object.keys(result).sort().join(',');
      if (command.action === 'post') {
        const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
        if (![200, 201].includes(response.status) || keys !== 'id,ok' ||
            typeof result.id !== 'string' || !uuid.test(result.id)) throw Error('invalid post receipt');
      } else if (response.status !== 200 || keys !== 'ok') {
        throw Error('invalid wall receipt');
      }
    }
    return {...result, status:response.status};
  };
}

export function mountCommunityWall(root, {request, staff = false} = {}) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  request ??= wallTransport(win, staff);
  let epoch = 0, busy = false, closed = false, proof, draft, notice, list, held, compose;
  const element = (tag, text) => {
    const el = doc.createElement(tag);
    if (text !== undefined) el.textContent = text;
    return el;
  };
  function reset() {
    epoch++;
    busy = false;
    proof = draft = notice = list = held = compose = null;
    root.replaceChildren();
    root.hidden = true;
    root.removeAttribute('aria-busy');
  }
  function button(label, action) {
    const current = epoch;
    const el = element('button', label);
    el.type = 'button';
    el.addEventListener('click', () => {
      if (current === epoch && !closed && !busy && root.contains(el)) action();
    });
    return el;
  }
  function setBusy(value) {
    busy = value;
    root.setAttribute('aria-busy', String(value));
    for (const el of root.querySelectorAll('button, textarea, select, input')) el.disabled = value;
  }
  function resources() {
    const link = element('a', 'Crisis & Emergency Help');
    link.href = '/crisis-help.html';
    const info = element('p', 'This wall is not monitored continuously. For immediate help, visit ');
    info.append(link, '.');
    return info;
  }
  function confirmChoice(label, command) {
    const box = element('details');
    box.append(element('summary', label), button('Confirm ' + label.toLowerCase(), () => write(command)));
    return box;
  }
  function reasonForm(label, options, action, id, revision) {
    const section = element('details');
    const field = element('label', 'Reason ');
    const select = element('select');
    select.append(new win.Option('Choose a reason', ''));
    for (const [code, title] of Object.entries(options)) select.append(new win.Option(title, code));
    select.required = true;
    select.setAttribute('aria-label', label + ' reason');
    field.append(select);
    section.append(element('summary', label));
    if (action === 'remove') section.append(element('p', 'This permanently removes the post, including the name shown on it. You cannot undo this.'));
    section.append(field, button('Confirm ' + label.toLowerCase(), () => {
      if (!select.reportValidity()) return;
      const command = {action, id, reason:select.value};
      if (revision !== undefined) command.revision = revision;
      void write(command);
    }));
    return section;
  }
  const reasons = {guidelines:'Guidelines', safety:'Safety', spam:'Spam'};
  function removal(row) {
    return reasonForm('Remove post', reasons, 'remove', row.id, row.revision);
  }
  function card(row) {
    const article = element('article');
    if (staff) {
      article.append(element('h3', 'Report · ' + row.reason),
        element('p', centralTime.format(row.reported_at * 1000)));
    } else {
      article.append(element('h3', row.author_label), element('p', centralTime.format(row.created_at * 1000)));
    }
    article.append(element('p', row.body));
    if (staff) {
      article.append(confirmChoice('Dismiss report', {action:'dismiss', id:row.report_id}));
      // The visibility ledger alternates hide (odd) and restore (even).
      if (row.revision % 2 === 0) {
        article.append(reasonForm('Hide post', reasons, 'hide', row.id, row.revision));
      } else {
        article.append(element('p', 'Currently hidden from members.'));
      }
      article.append(removal(row));
    } else if (row.own) {
      article.append(confirmChoice('Delete my post', {action:'delete', id:row.id}));
    } else {
      article.append(button('Hide for me', () => write({action:'hide', id:row.id})),
        reasonForm('Report and hide', {spam:'Spam', harassment:'Harassment', privacy:'Privacy',
          crisis:'Crisis concern', other:'Other'}, 'report', row.id));
    }
    return article;
  }
  function composer() {
    const form = element('form');
    const label = element('label', 'Write a post ');
    const text = element('textarea');
    text.maxLength = 2000;
    text.required = true;
    text.rows = 4;
    label.append(text);
    const agree = element('input');
    agree.type = 'checkbox';
    agree.required = true;
    const consent = element('label');
    consent.append(agree, ' I understand who can see my post and agree to the guidelines.');
    const submit = element('button', 'Post to community');
    submit.type = 'submit';
    form.append(element('p', 'Members can immediately see and copy your post, first name and last initial. ' +
      'Use fictional details only. Be respectful. Leave out personal, health and contact details.'),
    label, consent, submit);
    const current = epoch;
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (closed || busy || current !== epoch || !root.contains(form) || !form.reportValidity()) return;
      const body = text.value.trim();
      if (!/[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u.test(body)) {
        notice.textContent = 'Write a message first.';
        text.focus();
        return;
      }
      if (draft?.body !== body) draft = {body, request_id:win.crypto.randomUUID()};
      void write({action:'post', ...draft, guidelines_accepted:true});
    });
    return form;
  }

  function frame() {
    notice = element('p');
    notice.setAttribute('role', 'status');
    notice.tabIndex = -1;
    list = element('section');
    list.setAttribute('aria-label', staff ? 'Open reports' : 'Recent posts');
    root.append(element('h2', staff ? 'Community wall reports' : 'Community wall'), resources());
    if (!staff) {
      compose = composer();
      root.append(compose);
    }
    root.append(button('Refresh', () => load()), notice, list);
    if (staff) {
      held = element('section');
      held.setAttribute('aria-label', 'Hidden posts');
      root.append(held);
    }
    root.hidden = false;
  }
  function hiddenCard(row, index) {
    const article = element('article');
    article.append(element('h4', 'Hidden post ' + (index + 1)),
      button('Review hidden post', () => reviewPost(article, row)));
    return article;
  }

  async function reviewPost(article, row) {
    const current = epoch;
    setBusy(true);
    try {
      const result = await request({reviewHidden:row.id});
      if (current !== epoch) return;
      if (!result.ok || !proof || result.proof !== proof) return reset();
      const post = result.review;
      if (!post || post.id !== row.id || post.revision !== row.revision) {
        setBusy(false);
        return await load({}, 'The hidden list changed. Review it again.');
      }
      const text = element('p', post.body);
      text.tabIndex = -1;
      article.replaceChildren(text, element('p', 'Restoring makes this post visible to eligible members again.'),
        confirmChoice('Restore post', {action:'restore', id:post.id, revision:post.revision}), removal(post));
      text.focus();
    } catch {
      if (current === epoch) reset();
    } finally {
      if (current === epoch) setBusy(false);
    }
  }

  function replacePage(result, position) {
    if (staff && position.reviewPosts) {
      held.hidden = true;
      held.replaceChildren();
      list.setAttribute('aria-label', 'Wall posts');
      list.replaceChildren(element('h3', 'Wall posts'),
        button('Back to reports', () => load()));
      for (const post of result.posts) {
        const article = element('article');
        article.append(element('h4', centralTime.format(post.created_at * 1000)),
          element('p', post.body), removal(post));
        list.append(article);
      }
      if (!result.posts.length) list.append(element('p', 'No posts on this page.'));
      if (result.before) list.append(button('Older wall posts', () =>
        load({reviewPosts:true, before:result.before}, 'Next page of wall posts.')));
      return;
    }
    const rows = staff ? result.reports : result.posts;
    if (!Array.isArray(rows)) throw Error('invalid page');
    list.replaceChildren();
    if (staff) {
      held.hidden = false;
      list.setAttribute('aria-label', 'Open reports');
      list.append(button('Review wall posts', () => load({reviewPosts:true})), element('h3', 'Open reports'));
    }
    list.append(...rows.map(card));
    if (!rows.length) list.append(element('p', staff ? 'No open reports on this page.' : 'No posts to show.'));
    if (!staff) {
      if (result.before) list.append(button('Older posts', () => load({before:result.before})));
      return;
    }
    if (result.afterReport) list.append(button('More reports', () =>
      load({...position, afterReport:result.afterReport}, 'Next page of reports.')));
    held.replaceChildren(element('h3', 'Hidden posts'), ...result.hidden.map(hiddenCard));
    if (!result.hidden.length) held.append(element('p', 'No hidden posts on this page.'));
    if (result.before) held.append(button('Older hidden posts', () =>
      load({...position, before:result.before}, 'Next page of hidden posts.')));
  }

  async function load(position = {}, message = '') {
    if (busy || closed) return;
    const current = epoch;
    setBusy(true);
    try {
      const result = await request(position);
      if (current !== epoch) return;
      if (!result.ok || !result.proof || (proof && result.proof !== proof)) {
        reset();
        return;
      }
      proof = result.proof;
      if (!notice) frame();
      replacePage(result, position);
      notice.textContent = message;
      if (message) notice.focus();
    } catch {
      if (current === epoch) reset();
    } finally {
      if (current === epoch) setBusy(false);
    }
  }
  async function write(command) {
    if (busy || closed || !proof) return;
    const current = epoch;
    setBusy(true);
    try {
      const result = await request({command, proof});
      if (current !== epoch) return;
      if ([401,403,404].includes(result.status)) return reset();
      if (command.action === 'remove' && result.status === 409) {
        setBusy(false);
        return await load(undefined, 'Removal was not applied. Review again before making a new decision.');
      }
      if (!result.ok) {
        if (result.status >= 500) throw Error('uncertain');
        notice.textContent = result.status === 429 ? 'Posting limit reached. Try again later.' :
          'Unable to save this change. Check your entry and refresh.';
        return;
      }
      if (command.action === 'post') {
        compose.reset();
        draft = null;
      }
      setBusy(false);
      return await load(undefined, command.action === 'report'
        ? 'Report request processed. This does not contact emergency services.'
        : 'Request processed. Review the updated list.');
    } catch {
      if (current === epoch) notice.textContent = 'Result unknown. Refresh before trying again.';
    } finally {
      if (current === epoch) setBusy(false);
    }
  }
  function start(expectedProof) {
    if (closed) return;
    reset();
    proof = expectedProof;
    return load();
  }
  reset();
  win.addEventListener('pagehide', reset);
  async function verify() {
    if (closed || !proof) return false;
    const current = epoch;
    try {
      const result = await request({});
      return current === epoch && result.ok && !!proof && result.proof === proof;
    } catch {
      return false;
    }
  }
  return {start, reset, verify, dispose() {
    closed = true;
    reset();
    win.removeEventListener('pagehide', reset);
  }};
}

// Keep the preview dormant outside Customer-Test. The server makes the
// authorization decision, including current moderator grants on Staff reads.
export function bindCommunityWallPage(win) {
  if (win.location.origin !== 'https://customer-test.legacy-hub-5qo.pages.dev') return;
  const doc = win.document;
  const member = doc.getElementById('portalCommunityWall');
  const moderator = doc.getElementById('staffCommunityWall');
  if (!!member === !!moderator) return;
  const section = member || moderator;
  const logout = doc.getElementById('portalLogoutBtn');
  const root = doc.createElement('div');
  section.replaceChildren(root);
  const request = wallTransport(win, !!moderator);
  const view = mountCommunityWall(root, {request, staff:!!moderator});
  let generation = 0, active = false, stopped = false;
  let owner, recheckOnOpen = false;
  function sameOwner() {
    return !member || (!!owner && owner === win.portalFunctionalOwner && !logout.disabled);
  }

  function invalidate() {
    generation++;
    owner = undefined;
    recheckOnOpen = false;
    active = false;
    section.hidden = true;
    view.reset();
  }
  async function start(expectedProof) {
    invalidate();
    if (stopped || (member && (!win.portalFunctionalOwner || !logout || logout.disabled ||
        typeof expectedProof !== 'string' || !/^[0-9a-f]{64}$/.test(expectedProof)))) return;
    const current = generation;
    owner = win.portalFunctionalOwner;
    await view.start(expectedProof);
    if (current !== generation || root.hidden) return;
    if (!sameOwner()) return invalidate();
    active = true;
    if (recheckOnOpen) return recheck();
    section.hidden = doc.visibilityState === 'hidden';
  }
  function hide() {
    stopped = true;
    invalidate();
  }
  async function show(event) {
    if (!event.persisted) return;
    stopped = false;
    if (moderator) return start();
    // Returning via browser history must not replay the portal login flow.
    const owner = win.portalFunctionalOwner;
    if (!owner || !logout || logout.disabled) return;
    const current = ++generation;
    try {
      const response = await win.fetch('/api/portal/me', {
        credentials:'same-origin', mode:'same-origin', cache:'no-store', redirect:'error',
        headers:{Accept:'application/json'}
      });
      if (response.status !== 200 || response.redirected) return;
      const me = await response.json();
      if (current !== generation || win.portalFunctionalOwner !== owner ||
          me?.ok !== true || me.profile?.id !== owner) return;
      await start(me.wall_session);
    } catch {
      if (current === generation) invalidate();
    }
  }
  async function recheck() {
    if (stopped) return;
    // Focus may return while the first authenticated response is still in flight.
    // Keep the section hidden until the same session has been verified again.
    if (!active) {
      recheckOnOpen = true;
      return;
    }
    section.hidden = true;
    const current = ++generation;
    if (doc.visibilityState === 'hidden') return;
    const valid = await view.verify();
    if (current !== generation) return;
    if (!valid || !sameOwner()) return invalidate();
    section.hidden = false;
  }
  win.addEventListener('pagehide', hide);
  win.addEventListener('pageshow', show);
  win.addEventListener('focus', recheck);
  doc.addEventListener('visibilitychange', recheck);
  if (member) {
    win.portalWallRefresh = start;
    win.portalWallInvalidate = invalidate;
  } else {
    void start();
  }
  return () => {
    hide();
    view.dispose();
    win.removeEventListener('pagehide', hide);
    win.removeEventListener('pageshow', show);
    win.removeEventListener('focus', recheck);
    doc.removeEventListener('visibilitychange', recheck);
    if (member) {
      delete win.portalWallRefresh;
      delete win.portalWallInvalidate;
    }
  };
}

if (typeof window !== 'undefined') bindCommunityWallPage(window);
