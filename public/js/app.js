// Eagle Labs Academy: progressive enhancement only. Every page and form works without this file.
(function () {
  'use strict';
  var doc = document;
  doc.documentElement.classList.add('js');

  // Header border once the page scrolls
  var header = doc.querySelector('.site-header');
  if (header) {
    var onScroll = function () { header.classList.toggle('is-scrolled', window.scrollY > 8); };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
  }

  // Mobile navigation
  var menuBtn = doc.querySelector('[data-menu-toggle]');
  var mobileNav = doc.getElementById('mobile-nav');
  function setMenu(open) {
    if (!menuBtn || !mobileNav) return;
    menuBtn.setAttribute('aria-expanded', String(open));
    mobileNav.classList.toggle('is-open', open);
    doc.body.classList.toggle('nav-open', open);
    if (open) { var first = mobileNav.querySelector('a, button'); if (first) first.focus(); }
  }
  if (menuBtn && mobileNav) {
    menuBtn.addEventListener('click', function () { setMenu(menuBtn.getAttribute('aria-expanded') !== 'true'); });
    doc.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && mobileNav.classList.contains('is-open')) { setMenu(false); menuBtn.focus(); }
    });
    window.addEventListener('resize', function () { if (window.innerWidth >= 980) setMenu(false); });
  }

  // Close <details> dropdowns on outside click / Escape
  doc.addEventListener('click', function (e) {
    doc.querySelectorAll('details.dropdown[open]').forEach(function (d) { if (!d.contains(e.target)) d.removeAttribute('open'); });
  });
  doc.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    doc.querySelectorAll('details.dropdown[open]').forEach(function (d) { d.removeAttribute('open'); var s = d.querySelector('summary'); if (s) s.focus(); });
  });

  // Show / hide password
  doc.querySelectorAll('[data-password-toggle]').forEach(function (btn) {
    btn.hidden = false;
    btn.addEventListener('click', function () {
      var input = doc.getElementById(btn.getAttribute('aria-controls'));
      if (!input) return;
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.setAttribute('aria-pressed', String(show));
      btn.setAttribute('aria-label', show ? btn.dataset.hideLabel : btn.dataset.showLabel);
    });
  });

  // Loading state on submit, and a guard against double submission
  doc.querySelectorAll('form').forEach(function (form) {
    form.addEventListener('submit', function (e) {
      if (form.dataset.submitting === '1') { e.preventDefault(); return; }
      var btn = e.submitter || form.querySelector('button[type="submit"], button:not([type])');
      form.dataset.submitting = '1';
      if (btn && !btn.classList.contains('no-loading')) btn.classList.add('is-loading');
      setTimeout(function () { form.dataset.submitting = ''; if (btn) btn.classList.remove('is-loading'); }, 8000);
    });
  });

  // Confirmation dialogs for destructive or important actions: <button data-confirm="message">
  var dialog = doc.getElementById('confirm-dialog');
  doc.addEventListener('click', function (e) {
    var trigger = e.target.closest('[data-confirm]');
    if (!trigger || !dialog || typeof dialog.showModal !== 'function') return;
    if (trigger.dataset.confirmed === '1') { trigger.dataset.confirmed = ''; return; }
    e.preventDefault();
    dialog.querySelector('[data-confirm-text]').textContent = trigger.getAttribute('data-confirm');
    dialog.showModal();
    dialog.addEventListener('close', function onClose() {
      dialog.removeEventListener('close', onClose);
      if (dialog.returnValue === 'ok') { trigger.dataset.confirmed = '1'; trigger.click(); }
    });
  });

  // Filters that apply as soon as a select changes
  doc.querySelectorAll('[data-autosubmit]').forEach(function (form) {
    form.querySelectorAll('select').forEach(function (s) { s.addEventListener('change', function () { form.requestSubmit ? form.requestSubmit() : form.submit(); }); });
  });

  // Schedule slot rows (admin cohort form)
  var slots = doc.querySelector('[data-slots]');
  if (slots) {
    var template = doc.getElementById('slot-template');
    doc.querySelector('[data-add-slot]').addEventListener('click', function () {
      slots.appendChild(template.content.cloneNode(true));
    });
    slots.addEventListener('click', function (e) {
      var rm = e.target.closest('[data-remove-slot]');
      if (rm) rm.closest('.slot-row').remove();
    });
  }

  // Reveal-on-scroll for marketing sections (skipped entirely when motion is reduced)
  if ('IntersectionObserver' in window && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) { if (en.isIntersecting) { en.target.classList.add('is-visible'); io.unobserve(en.target); } });
    }, { rootMargin: '0px 0px -8% 0px' });
    doc.querySelectorAll('.reveal').forEach(function (el) { io.observe(el); });
  } else {
    doc.querySelectorAll('.reveal').forEach(function (el) { el.classList.add('is-visible'); });
  }
})();
