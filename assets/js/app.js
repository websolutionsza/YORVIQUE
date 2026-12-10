/**
 * ============================================================================
 *  YORVIQUE — FRONT-END APPLICATION
 * ----------------------------------------------------------------------------
 *  Handles:
 *    - Brand asset resolution (favicon, logo, etc.) from brand-config.js
 *    - Mobile menu toggle + reveal-on-scroll animations
 *    - Drag-and-drop and file-picker upload
 *    - Real upload progress via XMLHttpRequest (when supported by the server)
 *    - Shareable link display, copy-to-clipboard, open, reset
 *    - Service worker registration (PWA)
 *    - Online/offline detection
 *    - Footer year stamp
 *  This file is framework-free vanilla JavaScript. It depends on
 *  /config/brand-config.js being loaded first.
 * ============================================================================
 */
(function () {
  'use strict';

  // --------------------------------------------------------------------------
  // 0. Helpers
  // --------------------------------------------------------------------------
  const $  = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));
  const cfg = window.YORVIQUE_CONFIG || {};
  const STORAGE = cfg.storage || {};
  const MAX_FILE_SIZE = STORAGE.maxFileSizeBytes || (25 * 1024 * 1024);
  const UPLOAD_ENDPOINT = STORAGE.uploadEndpoint || '/api/upload';

  // Image-only platform. The server re-validates by magic bytes, but the
  // client also checks the declared type so the user gets an instant, friendly
  // error for non-image picks before any upload is attempted.
  const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  const EXPIRY_OPTIONS = [1800, 3600, 21600]; // 30m, 1h, 6h (seconds)
  let selectedExpiry = 1800; // default; updated by the expiry picker

  function formatBytes(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    const val = bytes / Math.pow(k, i);
    return val.toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
  }

  function getExtension(name) {
    const dot = name.lastIndexOf('.');
    if (dot < 0 || dot === name.length - 1) return '';
    return name.slice(dot + 1).toUpperCase();
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function showToast(message, kind) {
    const toast = $('[data-toast]');
    if (!toast) return;
    toast.textContent = message;
    toast.classList.remove('error', 'success');
    if (kind) toast.classList.add(kind);
    toast.classList.add('is-visible');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(function () {
      toast.classList.remove('is-visible');
    }, 3600);
  }

  // --------------------------------------------------------------------------
  // 1. Brand asset resolution
  //    The HTML already references local paths directly for the first paint
  //    (so favicons work even before JS runs). Here we patch the logo <img>
  //    source from brand-config so the config is the single source of truth.
  // --------------------------------------------------------------------------
  function applyBrandAssets() {
    const assets = cfg.assets || {};
    $$('[data-brand-asset="logo"]').forEach(function (img) {
      if (assets.logo && assets.logo.local) {
        // Already set in HTML to /yorvique.png. Keep it as-is unless overridden.
        if (img.getAttribute('src') !== assets.logo.local) {
          img.setAttribute('src', assets.logo.local);
        }
        if (assets.logo.alt) img.setAttribute('alt', assets.logo.alt);
      }
    });
    // Set the document title from the config (consistent across pages).
    if (cfg.brand && cfg.brand.name && document.title.indexOf(cfg.brand.name) === -1) {
      // Only modify if for some reason the brand name is missing.
    }
    // Footer year stamp
    $$('[data-year]').forEach(function (el) {
      el.textContent = String(cfg.brand && cfg.brand.copyrightYear || new Date().getFullYear());
    });
  }

  // --------------------------------------------------------------------------
  // 2. Mobile menu + reveal-on-scroll
  // --------------------------------------------------------------------------
  function initNavigation() {
    const toggle = $('[data-menu-toggle]');
    const nav = $('[data-nav]');
    if (toggle && nav) {
      toggle.addEventListener('click', function () {
        const open = nav.classList.toggle('is-open');
        toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
      // Close menu when a link is clicked (mobile)
      $$('a', nav).forEach(function (a) {
        a.addEventListener('click', function () {
          nav.classList.remove('is-open');
          toggle.setAttribute('aria-expanded', 'false');
        });
      });
    }
  }

  function initReveal() {
    const revealEls = $$('[data-reveal]');
    // Always reveal immediately if there is nothing to observe or IO is missing.
    if (!('IntersectionObserver' in window) || revealEls.length === 0) {
      revealEls.forEach(function (el) { el.classList.add('is-visible'); });
      return;
    }
    const io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          io.unobserve(entry.target);
        }
      });
    }, { rootMargin: '0px 0px 0px 0px', threshold: 0.01 });
    revealEls.forEach(function (el) { io.observe(el); });
    // Safety-net: if any element is still hidden after 2.5s (e.g. it never
    // entered the viewport because the page is short, or the observer failed
    // to fire), force it visible. Content should never stay invisible.
    setTimeout(function () {
      revealEls.forEach(function (el) { el.classList.add('is-visible'); });
    }, 2500);
  }


  // --------------------------------------------------------------------------
  // 4. Upload
  // --------------------------------------------------------------------------
  function initUpload() {
    const dropzone   = $('[data-dropzone]');
    const fileInput  = $('[data-file-input]');
    const fileList   = $('[data-file-list]');
    const submitBtn  = $('[data-drop-submit]');
    const statusEl   = $('[data-drop-status]');
    const shareBox   = $('[data-share-result]');
    const shareUrlEl = $('[data-share-url]');
    const shareOpen  = $('[data-share-open]');
    const shareCopy  = $('[data-share-copy]');
    const shareCopyAlt = $('[data-share-copy-alt]');
    const shareReset = $('[data-share-reset]');
    const copyLabel  = $('[data-share-copy-label]');
    const shareNative = $('[data-share-native]');
    const shareExpiryNote = $('[data-share-expiry-note]');
    const expiryPicker = $('[data-expiry-picker]');
    const dropHint   = $('#drop-zone-hint');

    if (!dropzone || !fileInput) return;

    let selectedFile = null;
    let currentXhr = null;

    // Update the hint to reflect the actual max size
    if (dropHint) {
      dropHint.textContent = 'Up to ' + formatBytes(MAX_FILE_SIZE) + ' · private by default';
    }

    // --- Drag-and-drop handlers ---
    ['dragenter', 'dragover'].forEach(function (evt) {
      dropzone.addEventListener(evt, function (e) {
        e.preventDefault();
        e.stopPropagation();
        dropzone.classList.add('is-dragging');
      });
    });
    ['dragleave', 'dragend', 'drop'].forEach(function (evt) {
      dropzone.addEventListener(evt, function (e) {
        e.preventDefault();
        e.stopPropagation();
        dropzone.classList.remove('is-dragging');
      });
    });
    dropzone.addEventListener('drop', function (e) {
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files.length) {
        handleFileSelected(files[0]);
      }
    });

    // Keyboard accessibility: Enter / Space opens the file picker
    dropzone.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        fileInput.click();
      }
    });
    dropzone.addEventListener('click', function (e) {
      // Avoid double-trigger when the label inside is clicked
      if (e.target.closest('label')) return;
      fileInput.click();
    });

    fileInput.addEventListener('change', function () {
      if (fileInput.files && fileInput.files[0]) {
        handleFileSelected(fileInput.files[0]);
      }
    });

    function handleFileSelected(file) {
      // Hide any previous share result
      hideShareResult();
      // Validate size
      if (file.size > MAX_FILE_SIZE) {
        setStatus('That file is too large. Maximum is ' + formatBytes(MAX_FILE_SIZE) + '.', 'error');
        showToast('File too large.', 'error');
        submitBtn.disabled = true;
        selectedFile = null;
        renderFileList(null);
        return;
      }
      // Validate non-empty name
      if (!file.name || file.name === '.') {
        setStatus('That image does not have a valid name.', 'error');
        submitBtn.disabled = true;
        selectedFile = null;
        renderFileList(null);
        return;
      }
      // Image-only: reject non-image picks client-side. The server re-checks
      // by magic bytes, but this gives an instant, friendly error.
      const declaredType = (file.type || '').toLowerCase();
      if (ALLOWED_IMAGE_TYPES.indexOf(declaredType) === -1) {
        setStatus('Unsupported file type. YORVIQUE only accepts JPG, PNG, WEBP and GIF images.', 'error');
        showToast('Only JPG, PNG, WEBP and GIF are supported.', 'error');
        submitBtn.disabled = true;
        selectedFile = null;
        renderFileList(null);
        return;
      }
      selectedFile = file;
      renderFileList(file);
      setStatus('Ready to upload ' + escapeHtml(file.name) + '.', '');
      submitBtn.disabled = false;
    }

    function renderFileList(file) {
      fileList.innerHTML = '';
      if (!file) return;
      const ext = getExtension(file.name) || 'FILE';
      const row = document.createElement('div');
      row.className = 'file-row';
      row.innerHTML =
        '<span class="file-row-icon">' + escapeHtml(ext.slice(0, 4)) + '</span>' +
        '<div class="file-row-copy">' +
          '<strong>' + escapeHtml(file.name) + '</strong>' +
          '<span>' + formatBytes(file.size) + ' · ' + escapeHtml(file.type || 'unknown type') + '</span>' +
        '</div>' +
        '<button class="file-remove" type="button" aria-label="Remove file" data-remove>×</button>';
      fileList.appendChild(row);
      const removeBtn = row.querySelector('[data-remove]');
      removeBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        selectedFile = null;
        fileInput.value = '';
        renderFileList(null);
        submitBtn.disabled = true;
        setStatus('Nothing uploaded yet.', '');
      });
    }

    function setStatus(text, kind) {
      statusEl.textContent = text;
      statusEl.classList.remove('error', 'success');
      if (kind) statusEl.classList.add(kind);
    }

    // --- Upload submission ---
    submitBtn.addEventListener('click', function () {
      if (!selectedFile) return;
      startUpload(selectedFile);
    });

    function startUpload(file) {
      submitBtn.disabled = true;
      dropzone.classList.add('is-uploading');
      setStatus('Uploading… 0%', '');
      showToast('Uploading ' + file.name + '…');

      const xhr = new XMLHttpRequest();
      currentXhr = xhr;

      // Real progress events — these fire in modern browsers when uploading.
      xhr.upload.addEventListener('progress', function (e) {
        if (e.lengthComputable) {
          const pct = Math.round((e.loaded / e.total) * 100);
          setStatus('Uploading… ' + pct + '%', '');
        }
      });

      xhr.addEventListener('load', function () {
        dropzone.classList.remove('is-uploading');
        currentXhr = null;
        let body = null;
        try { body = JSON.parse(xhr.responseText); } catch (e) { body = null; }
        if (xhr.status >= 200 && xhr.status < 300 && body && body.id) {
          // Construct the shareable URL using the current origin.
          // Primary link path is /i/<id> (direct image). Falls back to /d/
          // only if a non-default downloadPathPrefix was configured.
          const prefix = (STORAGE.downloadPathPrefix || '/i/');
          const shareableUrl = window.location.origin + prefix + body.id;
          showShareResult(shareableUrl, file, body.expiresAt, body.expiresIn);
          setStatus('Upload complete. Link is ready.', 'success');
          showToast('Link is ready.', 'success');
        } else {
          const msg = (body && body.error) ? body.error : ('Upload failed (HTTP ' + xhr.status + ').');
          setStatus(msg, 'error');
          showToast(msg, 'error');
          submitBtn.disabled = false;
        }
      });

      xhr.addEventListener('error', function () {
        dropzone.classList.remove('is-uploading');
        currentXhr = null;
        // If we appear to be offline, give a clearer message.
        if (!navigator.onLine) {
          setStatus('You are offline. Uploads require an internet connection.', 'error');
          showToast('You are offline.', 'error');
        } else {
          setStatus('Network error during upload. Please try again.', 'error');
          showToast('Network error.', 'error');
        }
        submitBtn.disabled = false;
      });

      xhr.addEventListener('abort', function () {
        dropzone.classList.remove('is-uploading');
        currentXhr = null;
        setStatus('Upload cancelled.', 'error');
        submitBtn.disabled = false;
      });

      const formData = new FormData();
      formData.append('file', file, file.name);
      formData.append('expiresIn', String(selectedExpiry));
      xhr.open('POST', UPLOAD_ENDPOINT, true);
      xhr.send(formData);
    }

    // --- Share result display + copy + open + reset ---

    // Format a millisecond duration as a human label (e.g. "30 min", "1 hour").
    function formatDurationLabel(ms) {
      const sec = Math.round(ms / 1000);
      if (sec <= 60) return sec + ' sec';
      if (sec < 3600) return Math.round(sec / 60) + ' min';
      const h = sec / 3600;
      if (h <= 1.5) return '1 hour';
      return Math.round(h) + ' hours';
    }

    function showShareResult(url, file, expiresAt, expiresIn) {
      shareUrlEl.value = url;
      shareOpen.setAttribute('href', url);
      shareBox.classList.add('is-visible');
      if (copyLabel) copyLabel.textContent = 'Copy';
      shareCopy.classList.remove('copied');
      shareCopyAlt.classList.remove('copied');
      // Expiry confirmation line — only shown if the server returned an expiry.
      if (shareExpiryNote && expiresAt) {
        const dur = formatDurationLabel((expiresIn || 0) * 1000);
        const d = new Date(expiresAt);
        const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        shareExpiryNote.textContent =
          'This link is live for ' + dur + ' and will stop working around ' + timeStr + '. ' +
          'Anyone with the link can view the image until then.';
        shareExpiryNote.removeAttribute('hidden');
      } else if (shareExpiryNote) {
        shareExpiryNote.setAttribute('hidden', '');
      }
      // Auto-select the URL text for easy keyboard copy
      setTimeout(function () {
        shareUrlEl.focus();
        shareUrlEl.select();
      }, 50);
    }

    function hideShareResult() {
      shareBox.classList.remove('is-visible');
      shareUrlEl.value = '';
      if (shareExpiryNote) shareExpiryNote.setAttribute('hidden', '');
    }

    // --- Native share (Web Share API) with copy-link fallback ---
    // Cancelling the share sheet does NOT delete or invalidate the image.
    function nativeShare(url) {
      if (!url) return;
      const shareData = {
        title: 'YORVIQUE image',
        text: 'Here is the image link:',
        url: url
      };
      if (navigator.share) {
        navigator.share(shareData).then(function () {
          showToast('Shared.', 'success');
        }).catch(function (err) {
          // AbortError = user cancelled the sheet — do nothing, no error toast.
          if (err && err.name !== 'AbortError') {
            showToast('Sharing is not available right now. Link copied instead.', '');
            fallbackCopy(url);
          }
        });
      } else {
        // No Web Share API — fall back to copying the link.
        fallbackCopy(url);
        showToast('Link copied (sharing not supported on this browser).', 'success');
      }
    }
    if (shareNative) {
      shareNative.addEventListener('click', function () { nativeShare(shareUrlEl.value); });
    }

    // --- Expiry picker ---
    if (expiryPicker) {
      const opts = $$('[data-expiry]', expiryPicker);
      opts.forEach(function (opt) {
        opt.addEventListener('click', function () {
          if (opt.disabled || opt.classList.contains('is-disabled')) return;
          const val = parseInt(opt.getAttribute('data-expiry') || '0', 10);
          if (EXPIRY_OPTIONS.indexOf(val) === -1) return;
          opts.forEach(function (o) {
            o.classList.remove('is-active');
            o.setAttribute('aria-checked', 'false');
          });
          opt.classList.add('is-active');
          opt.setAttribute('aria-checked', 'true');
          selectedExpiry = val;
        });
      });
    }

    function copyShareUrl(btn) {
      const url = shareUrlEl.value;
      if (!url) return;
      // Prefer the async clipboard API; fall back to a hidden textarea.
      function markCopied() {
        btn.classList.add('copied');
        if (btn === shareCopy && copyLabel) copyLabel.textContent = 'Copied!';
        showToast('Link copied to clipboard.', 'success');
        setTimeout(function () {
          btn.classList.remove('copied');
          if (btn === shareCopy && copyLabel) copyLabel.textContent = 'Copy';
        }, 1800);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(markCopied, function () {
          fallbackCopy(url); markCopied();
        });
      } else {
        fallbackCopy(url); markCopied();
      }
    }

    function fallbackCopy(text) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'absolute';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (e) {}
      document.body.removeChild(ta);
    }

    if (shareCopy) shareCopy.addEventListener('click', function () { copyShareUrl(shareCopy); });
    if (shareCopyAlt) shareCopyAlt.addEventListener('click', function () { copyShareUrl(shareCopyAlt); });

    if (shareReset) {
      shareReset.addEventListener('click', function () {
        hideShareResult();
        selectedFile = null;
        fileInput.value = '';
        renderFileList(null);
        submitBtn.disabled = true;
        setStatus('Nothing uploaded yet.', '');
      });
    }

    // Allow user to cancel an in-flight upload with Esc
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && currentXhr) {
        currentXhr.abort();
      }
    });

    // Expose the file-selected handler so initShareTarget can feed an incoming
    // shared image into the normal upload flow.
    _handleSharedFile = handleFileSelected;
  }

  // Module-level ref populated by initUpload(); used by initShareTarget.
  var _handleSharedFile = null;

  // --------------------------------------------------------------------------
  // 4b. Web Share Target — incoming image from another app
  //     When the OS shares an image into YORVIQUE, the service worker stashes
  //     it in the 'yorvique-share-target' cache and redirects to /?shared=1.
  //     Here we read that stashed image, hand it to the upload flow, and clean
  //     up the cache. No-op if the page was opened normally.
  // --------------------------------------------------------------------------
  function initShareTarget() {
    var params = new URLSearchParams(window.location.search);
    if (params.get('shared') !== '1') return;
    if (!('caches' in window)) return;
    // Clean the URL so a refresh does not re-trigger.
    try {
      window.history.replaceState({}, document.title, window.location.pathname);
    } catch (e) {}
    caches.open('yorvique-share-target').then(function (cache) {
      return cache.match('shared-image');
    }).then(function (resp) {
      if (!resp) return null;
      var filename = resp.headers.get('X-Shared-Filename') || 'shared-image';
      var type = resp.headers.get('Content-Type') || 'image/png';
      return resp.blob().then(function (blob) {
        return { file: new File([blob], filename, { type: type }) };
      });
    }).then(function (data) {
      if (!data || !_handleSharedFile) return;
      // Validate it is an image before feeding it in.
      if (ALLOWED_IMAGE_TYPES.indexOf((data.file.type || '').toLowerCase()) === -1) {
        showToast('Shared file is not a supported image type.', 'error');
        return;
      }
      _handleSharedFile(data.file);
      showToast('Image received from share. Pick how long, then make the link.', 'success');
    }).catch(function () { /* ignore */ });
    // Always wipe the share-target cache after reading.
    caches.open('yorvique-share-target').then(function (cache) {
      cache.keys().then(function (keys) {
        keys.forEach(function (k) { cache.delete(k); });
      });
    }).catch(function () {});
  }

  // --------------------------------------------------------------------------
  // 5. Service worker registration (PWA)
  // --------------------------------------------------------------------------
  function initServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    // Only register on http/https (not file://)
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/service-worker.js', { scope: '/' })
        .catch(function (err) {
          // Non-fatal — the app still works without the SW.
          console.warn('YORVIQUE: service worker registration failed.', err);
        });
      // Handle service worker updates
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        // The new SW has taken control — reload once so the user gets the
        // latest version of the app shell.
        if (!window.__yorviqueReloading) {
          window.__yorviqueReloading = true;
          window.location.reload();
        }
      });
    });
  }

  // --------------------------------------------------------------------------
  // 6. Online/offline banner
  // --------------------------------------------------------------------------
  function initOnlineStatus() {
    const banner = $('[data-offline-banner]');
    if (!banner) return;
    function update() {
      if (navigator.onLine) {
        banner.classList.remove('is-visible');
      } else {
        banner.classList.add('is-visible');
      }
    }
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    update();
  }

  // --------------------------------------------------------------------------
  // 7. Boot
  // --------------------------------------------------------------------------
  // Remove the no-js class ASAP so the data-reveal animation kicks in. If JS
  // is disabled, the class stays and CSS shows all reveal elements plainly.
  document.documentElement.classList.remove('no-js');

  document.addEventListener('DOMContentLoaded', function () {
    applyBrandAssets();
    initNavigation();
    initReveal();
    initUpload();
    initShareTarget();
    initOnlineStatus();
    initServiceWorker();
  });
})();
