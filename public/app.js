document.addEventListener('DOMContentLoaded', () => {
  // Elements
  const form = document.getElementById('convertForm');
  const urlInput = document.getElementById('urlInput');
  const submitBtn = document.getElementById('submitBtn');
  const btnText = submitBtn.querySelector('.btn-text');
  const spinner = document.getElementById('spinner');
  const pasteBtn = document.getElementById('pasteBtn');
  const clearBtn = document.getElementById('clearBtn');
  const detectedLabel = document.getElementById('detectedLabel');
  const providersBar = document.getElementById('providersBar');

  // Error Card
  const errorCard = document.getElementById('errorCard');
  const errorTitle = document.getElementById('errorTitle');
  const errorMsg = document.getElementById('errorMsg');

  // Results Section
  const resultsSection = document.getElementById('resultsSection');
  const fileResult = document.getElementById('fileResult');
  const fileName = document.getElementById('fileName');
  const fileMimeTag = document.getElementById('fileMimeTag');
  const serviceBadge = document.getElementById('serviceBadge');
  const fileSizeBadge = document.getElementById('fileSizeBadge');

  // Metrics
  const metricProvider = document.getElementById('metricProvider');
  const metricSize = document.getElementById('metricSize');
  const metricBytes = document.getElementById('metricBytes');
  const metricPipeline = document.getElementById('metricPipeline');

  // Direct Stream
  const directStreamInput = document.getElementById('directStreamInput');
  const copyStreamBtn = document.getElementById('copyStreamBtn');
  const downloadLinkBtn = document.getElementById('downloadLinkBtn');

  // Quota Warning
  const quotaWarningCard = document.getElementById('quotaWarningCard');
  const quotaWarningMsg = document.getElementById('quotaWarningMsg');

  // Terminal Switcher
  const termTabs = document.querySelectorAll('.term-tab');
  const terminalCode = document.getElementById('terminalCode');
  const copyTermBtn = document.getElementById('copyTermBtn');

  // Folder Result
  const folderResult = document.getElementById('folderResult');
  const folderName = document.getElementById('folderName');
  const folderSubtitle = document.getElementById('folderSubtitle');
  const folderItemsList = document.getElementById('folderItemsList');
  const copyAllFolderBtn = document.getElementById('copyAllFolderBtn');

  let currentActiveTab = 'curl';
  let currentResult = null;
  let currentFolderFiles = [];

  // Safely escape double-quoted shell arguments
  function escapeShellArg(str) {
    return String(str || '').replace(/([\\"$`])/g, '\\$1').replace(/[\r\n\0]/g, '');
  }

  // Only allow http/https URLs for links
  function safeHttpUrl(raw) {
    try {
      const parsed = new URL(raw, window.location.origin);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
    } catch (_) {}
    return '#';
  }

  // Format Bytes helper
  function formatBytes(bytes) {
    if (!bytes || isNaN(bytes) || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
  }

  // Detect Service (hostname-anchored)
  function detectServiceKey(url) {
    if (!url) return null;
    const trimmed = url.trim();
    if (/^[a-zA-Z0-9_-]{4,50}$/.test(trimmed)) return 'gofile';
    try {
      const parsed = new URL(trimmed.startsWith('http://') || trimmed.startsWith('https://') ? trimmed : `https://${trimmed}`);
      const h = parsed.hostname.toLowerCase();
      if (h === 'drive.google.com' || h === 'docs.google.com' || h === 'drive.usercontent.google.com' || h.endsWith('.googleusercontent.com')) return 'gdrive';
      if (h === 'mediafire.com' || h.endsWith('.mediafire.com')) return 'mediafire';
      if (h === 'mega.nz' || h.endsWith('.mega.nz')) return 'mega';
      if (h === 'anonfilesnew.com' || h.endsWith('.anonfilesnew.com')) return 'anonfiles';
      if (h === 'pixeldrain.com' || h.endsWith('.pixeldrain.com')) return 'pixeldrain';
      if (h === 'gofile.io' || h.endsWith('.gofile.io')) return 'gofile';
      if (h === 'dropbox.com' || h.endsWith('.dropbox.com') || h.endsWith('.dropboxusercontent.com')) return 'dropbox';
      if (h === '1drv.ms' || h === 'onedrive.live.com' || h.endsWith('.onedrive.live.com') || h.endsWith('.sharepoint.com')) return 'onedrive';
      if (h === 'buzzheavier.com' || h.endsWith('.buzzheavier.com') || h === 'bzzhr.co') return 'buzzheavier';
      if (h === 'catbox.moe' || h.endsWith('.catbox.moe')) return 'catbox';
      if (h === 'github.com' || h === 'raw.githubusercontent.com' || h.endsWith('.githubusercontent.com')) return 'github';
    } catch (_) {}
    return 'generic';
  }

  function getServiceName(key) {
    switch (key) {
      case 'gdrive': return 'Google Drive';
      case 'mediafire': return 'MediaFire';
      case 'mega': return 'MEGA';
      case 'anonfiles': return 'AnonFilesNew';
      case 'pixeldrain': return 'PixelDrain';
      case 'gofile': return 'Gofile';
      case 'dropbox': return 'Dropbox';
      case 'onedrive': return 'OneDrive';
      case 'buzzheavier': return 'Buzzheavier';
      case 'catbox': return 'Catbox';
      case 'github': return 'GitHub';
      default: return 'Unsupported';
    }
  }

  // Live Auto-Detection on Input
  function updateInputState() {
    const val = urlInput.value.trim();
    if (val.length > 0) {
      clearBtn.classList.remove('hidden');
    } else {
      clearBtn.classList.add('hidden');
    }

    const serviceKey = detectServiceKey(val);
    document.querySelectorAll('.provider-pill').forEach(pill => {
      if (serviceKey && pill.dataset.service === serviceKey) {
        pill.classList.add('active');
      } else {
        pill.classList.remove('active');
      }
    });

    if (serviceKey && serviceKey !== 'generic') {
      detectedLabel.textContent = `Detected: ${getServiceName(serviceKey)}`;
      detectedLabel.classList.add('detected');
    } else {
      detectedLabel.textContent = 'Auto-detecting provider';
      detectedLabel.classList.remove('detected');
    }
  }

  urlInput.addEventListener('input', updateInputState);

  // Clear Button
  clearBtn.addEventListener('click', () => {
    urlInput.value = '';
    updateInputState();
    urlInput.focus();
  });

  // Paste Button
  pasteBtn.addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        urlInput.value = text.trim();
        updateInputState();
        urlInput.focus();
      }
    } catch (err) {
      console.warn('Clipboard read error:', err);
    }
  });

  // Provider Pill click - simply focus the input
  document.querySelectorAll('.provider-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      urlInput.focus();
    });
  });

  // Form Submit
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideError();
    hideResults();

    const rawUrl = urlInput.value.trim();
    if (!rawUrl) return;

    setLoading(true);
    try {
      const res = await fetch('/api/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: rawUrl }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to resolve file URL');
      }

      displayResult(data.data);
    } catch (err) {
      showError('Resolution Failed', err.message);
    } finally {
      setLoading(false);
    }
  });

  // Display Result
  function displayResult(result) {
    currentResult = result;
    resultsSection.classList.remove('hidden');

    if (result.type === 'file' || (result.type === 'folder' && result.directStreamUrl)) {
      fileResult.classList.remove('hidden');
      if (result.files && result.files.length > 1) {
        folderResult.classList.remove('hidden');
      } else {
        folderResult.classList.add('hidden');
      }

      const sName = result.service || 'File';
      fileName.textContent = result.name || 'download_file';
      fileMimeTag.textContent = result.mimetype || 'application/octet-stream';

      serviceBadge.textContent = `☁️ ${sName}`;
      fileSizeBadge.textContent = `📦 ${result.sizeFormatted || 'Direct Stream'}`;

      metricProvider.textContent = sName;
      metricSize.textContent = result.sizeFormatted || 'Direct Stream';

      const raw = result.rawSize || result.size;
      metricBytes.textContent = raw ? `${Number(raw).toLocaleString()} B` : (result.sizeFormatted || 'Streaming Byte Pipeline');

      if (result.quotaExceeded) {
        if (quotaWarningCard) {
          quotaWarningCard.classList.remove('hidden');
          if (result.quotaNotice && quotaWarningMsg) {
            quotaWarningMsg.textContent = result.quotaNotice;
          }
        }
        metricPipeline.textContent = 'Quota-Locked by Google (Bypass Available)';
        metricPipeline.classList.add('warning-pipeline');
      } else {
        if (quotaWarningCard) quotaWarningCard.classList.add('hidden');
        metricPipeline.classList.remove('warning-pipeline');
        if (sName === 'Google Drive') {
          metricPipeline.textContent = 'Continuous Auto-Resuming Stream';
        } else {
          metricPipeline.textContent = 'Zero-Storage Raw Byte Pipe';
        }
      }

      directStreamInput.value = result.directStreamUrl || '';
      downloadLinkBtn.href = result.directStreamUrl || '#';

      updateTerminalSnippet();
    } else {
      fileResult.classList.add('hidden');
      folderResult.classList.remove('hidden');

      folderName.textContent = result.name || 'Folder Archive';
      folderSubtitle.textContent = `Contains ${(result.files || []).length} file(s)`;
      currentFolderFiles = result.files || [];

      renderFolderList(currentFolderFiles);
    }

    resultsSection.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  // Update Terminal Command Snippet (properly escaped & resume-ready for 500GB+)
  function updateTerminalSnippet() {
    if (!currentResult || !currentResult.directStreamUrl) return;
    const url = currentResult.directStreamUrl;
    const fn = currentResult.name || 'download';
    const shUrl = escapeShellArg(url);
    const shFn = escapeShellArg(fn);

    if (currentActiveTab === 'curl') {
      terminalCode.textContent = `curl -L -C - --retry 10 --retry-delay 5 -o "${shFn}" "${shUrl}"`;
    } else if (currentActiveTab === 'wget') {
      terminalCode.textContent = `wget -c --tries=10 --waitretry=5 --content-disposition "${shUrl}"`;
    } else if (currentActiveTab === 'aria2c') {
      terminalCode.textContent = `aria2c -c -s 16 -x 16 -k 1M --file-allocation=none --max-tries=10 -o "${shFn}" "${shUrl}"`;
    } else if (currentActiveTab === 'python') {
      const pyUrl = JSON.stringify(url);
      const pyFn = JSON.stringify(fn);
      terminalCode.textContent =
        `import requests\n\n` +
        `url = ${pyUrl}\n` +
        `out = ${pyFn}\n\n` +
        `with requests.get(url, stream=True, timeout=(30, 60)) as r:\n` +
        `    r.raise_for_status()\n` +
        `    with open(out, "wb") as f:\n` +
        `        for chunk in r.iter_content(chunk_size=1048576):\n` +
        `            if chunk:\n` +
        `                f.write(chunk)`;
    }
  }

  // Terminal Tab Switching
  termTabs.forEach(tab => {
    tab.addEventListener('click', () => {
      termTabs.forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      currentActiveTab = tab.dataset.tab;
      updateTerminalSnippet();
    });
  });

  // Copy Terminal Command
  copyTermBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(terminalCode.textContent);
      const original = copyTermBtn.textContent;
      copyTermBtn.textContent = 'Copied!';
      setTimeout(() => { copyTermBtn.textContent = original; }, 1500);
    } catch (_) {}
  });

  // Copy Stream Input Button
  copyStreamBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(directStreamInput.value);
      const span = copyStreamBtn.querySelector('span');
      const original = span.textContent;
      span.textContent = 'Copied!';
      copyStreamBtn.style.borderColor = '#10b981';
      setTimeout(() => {
        span.textContent = original;
        copyStreamBtn.style.borderColor = '';
      }, 1500);
    } catch (_) {}
  });

  // Render Folder Items safely via DOM APIs (prevents XSS)
  function renderFolderList(files) {
    folderItemsList.innerHTML = '';
    files.forEach(f => {
      const row = document.createElement('div');
      row.className = 'folder-row-item';

      const left = document.createElement('div');
      left.className = 'folder-row-left';

      const nameEl = document.createElement('span');
      nameEl.className = 'folder-item-name';
      nameEl.textContent = f.name || 'download';

      const metaEl = document.createElement('span');
      metaEl.className = 'folder-item-size';
      metaEl.textContent = `${f.sizeFormatted || 'File'} • ${f.mimetype || 'Stream'}`;

      left.appendChild(nameEl);
      left.appendChild(metaEl);

      const actions = document.createElement('div');
      actions.style.display = 'flex';
      actions.style.gap = '8px';

      const safeUrl = safeHttpUrl(f.directStreamUrl);

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'pill-action-btn copy-item-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(safeUrl);
          copyBtn.textContent = 'Copied!';
          setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
        } catch (_) {}
      });

      const dlLink = document.createElement('a');
      dlLink.href = safeUrl;
      dlLink.target = '_blank';
      dlLink.rel = 'noopener';
      dlLink.className = 'pill-action-btn';
      dlLink.style.textDecoration = 'none';
      dlLink.textContent = 'Download';

      actions.appendChild(copyBtn);
      actions.appendChild(dlLink);

      row.appendChild(left);
      row.appendChild(actions);
      folderItemsList.appendChild(row);
    });
  }

  // Copy All Folder Links
  copyAllFolderBtn.addEventListener('click', async () => {
    const allLinks = currentFolderFiles.map(f => f.directStreamUrl).join('\n');
    await navigator.clipboard.writeText(allLinks);
    copyAllFolderBtn.textContent = 'Copied All!';
    setTimeout(() => { copyAllFolderBtn.textContent = 'Copy All Stream Links'; }, 1500);
  });

  // UI State Helpers
  function setLoading(loading) {
    if (loading) {
      submitBtn.disabled = true;
      btnText.textContent = 'Resolving Stream...';
      spinner.classList.remove('hidden');
    } else {
      submitBtn.disabled = false;
      btnText.textContent = 'Generate Direct Stream Link';
      spinner.classList.add('hidden');
    }
  }

  function showError(title, msg) {
    errorTitle.textContent = title;
    errorMsg.textContent = msg;
    errorCard.classList.remove('hidden');
    errorCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function hideError() {
    errorCard.classList.add('hidden');
  }

  function hideResults() {
    resultsSection.classList.add('hidden');
    fileResult.classList.add('hidden');
    folderResult.classList.add('hidden');
    if (quotaWarningCard) quotaWarningCard.classList.add('hidden');
  }
});
