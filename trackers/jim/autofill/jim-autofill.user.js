// ==UserScript==
// @name         JIM Pahalgam registration autofill
// @namespace    homeserver-trackers
// @version      1.0
// @description  Fills JIM's course registration form. You type the password and captcha, and press Register.
// @match        https://www.jawaharinstitutepahalgam.com/registrations/register-new.php*
// @match        https://jawaharinstitutepahalgam.com/registrations/register-new.php*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

(() => {
  // First one the form lists wins. Basic course completed? Delete the basic line.
  const COURSES = [/\bbasic\b.*\bski|\bski.*\bbasic\b/i, /\bintermediate\b.*\bski|\bski.*\bintermediate\b/i];

  // Your details stay in Tampermonkey's own storage, not in this file.
  const DETAILS = [
    { key: 'name', field: 'candidatename', ask: 'Full name', ok: (v) => v.length > 1 },
    { key: 'mobile', field: 'mobile', ask: 'Mobile number (10 digits)', ok: (v) => /^\d{10}$/.test(v) },
    { key: 'email', field: 'email', ask: 'Email (this becomes your login)', ok: (v) => /^\S+@\S+\.\S+$/.test(v) },
    { key: 'jkResident', field: 'jkresident', ask: 'Resident of J&K? Yes or No', ok: (v) => /^(Yes|No)$/.test(v), initial: 'No' },
  ];

  function askDetails() {
    for (const d of DETAILS) {
      let v = GM_getValue(d.key, d.initial ?? '');
      do {
        v = prompt(`JIM autofill: ${d.ask}`, v)?.trim();
        if (v === undefined) return false;
      } while (!d.ok(v));
      GM_setValue(d.key, v);
    }
    return true;
  }

  const form = document.getElementById('form1');
  const bar = document.createElement('div');
  bar.id = 'jim-autofill-bar';
  bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99999;padding:12px 16px;font:16px/1.4 sans-serif;color:#fff;';
  document.body.append(bar);
  const say = (message, color) => {
    bar.textContent = message;
    bar.style.background = color;
  };

  function set(field, value) {
    const el = form.elements[field];
    if (!el) return false;
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value === value;
  }

  function fill() {
    if (!form) return say('JIM autofill: the form is not on this page. Fill it by hand.', '#b00020');
    if (!DETAILS.every((d) => d.ok(GM_getValue(d.key, ''))) && !askDetails()) {
      return say('JIM autofill: no details saved. Tampermonkey menu > Edit my details.', '#b00020');
    }
    const missed = DETAILS.filter((d) => !set(d.field, GM_getValue(d.key))).map((d) => d.ask);
    const listed = [...(form.elements.course?.options ?? [])].filter((o) => o.value);
    const course = COURSES.map((re) => listed.find((o) => re.test(o.text))).find(Boolean);
    if (!course) return say('JIM autofill: Basic / Intermediate Skiing is not listed, so registration is not open yet.', '#8a5a00');
    if (!set('course', course.value)) missed.push('course');
    if (missed.length) return say(`JIM autofill: could not fill ${missed.join(', ')}. Do those by hand.`, '#b00020');
    form.elements.password?.focus();
    say(`Filled for ${course.text.trim()}. Now choose a password (10+ characters), type the captcha, check everything and press Register.`, '#1b5e20');
  }

  GM_registerMenuCommand('Edit my details', () => askDetails() && fill());
  fill();
})();
