import { fmt, h, icon, PC } from './dom.js';
import { select, type Choice } from './select.js';
import { faceOf } from './explore.js';
import { ctxWord, faceName } from './facts.js';
import type { DeviceRecord, DevicesSnapshot, DeviceView, ModelRec, RemoteModelInfo } from './api.js';

export interface DevicesUiDeps {
  localSummary: () => { gpu: string; vram: string; ram: string; model: string; loaded: boolean };
  catalogModels: () => ModelRec[];
  toast: (msg: string) => void;
  onChange: () => void;
}

const STATUS_LABEL: Record<string, string> = {
  offline: 'Offline',
  idle: 'Off',
  loading: 'Loading…',
  loaded: 'Loaded',
  busy: 'Working…',
  error: 'Error',
};

function setRow(title: string, sub: string | null, control: HTMLElement | null): HTMLElement {
  return h('div', { class: 'set-row' },
    h('div', { class: 'set-text' },
      h('div', { class: 'set-title' }, title),
      sub ? h('div', { class: 'set-sub' }, sub) : null,
    ),
    control,
  );
}

function pcItem(ic: string, title: string, sub: string): HTMLElement {
  return h('div', { class: 'pc-item', title: `${title} · ${sub}` },
    h('span', { class: 'pc-icon' }, icon(ic, 16)),
    h('span', { class: 'pc-name' }, title),
    h('span', { class: 'pc-sub' }, sub),
  );
}

function memBar(label: string, usedGb: number | undefined, totalGb: number | undefined, note: string): HTMLElement {
  const pct = usedGb !== undefined && totalGb ? Math.min(100, (100 * usedGb) / totalGb) : 0;
  return h('div', { class: 'mem-row' },
    h('div', { class: 'mem-top' },
      h('span', { class: 'mem-label' }, label),
      h('span', { class: 'mem-val' }, usedGb !== undefined ? `${fmt(usedGb, 1)} GB` : '—'),
      totalGb ? h('span', { class: 'mem-of' }, `of ${fmt(totalGb, 1)} GB`) : null,
    ),
    h('div', { class: 'mem-bar' }, h('div', { class: 'mem-fill', style: { width: `${pct.toFixed(1)}%` } })),
    h('div', { class: 'mem-note' }, note),
  );
}

function formatRemoteModel(raw: string): { label: string; quant?: string; maker: string } {
  const clean = raw.replace(/\.gguf$/i, '').replace(/-0000\d-of-0000\d$/i, '');
  const qMatch = clean.match(/[-_]((?:UD-)?(?:IQ|Q)\d(?:_[A-Za-z0-9]+)*|MXFP\d|FP16|BF16|F16|q4|q5|q8)$/i);
  const quant = qMatch ? qMatch[1].toUpperCase() : undefined;
  const stem = quant ? clean.slice(0, -qMatch![0].length) : clean;
  const label = stem
    .replace(/[_-]+/g, ' ')
    .replace(/\b(qwen)(\d)/gi, '$1 $2')
    .replace(/\b(deepseek)\s*v?(\d)/gi, 'DeepSeek V$2')
    .replace(/\b(mimo)\b/gi, 'MiMo')
    .replace(/\b(gemma)(\d)/gi, 'Gemma $2')
    .replace(/\b(llama)(\d)/gi, 'Llama $2')
    .replace(/\s+/g, ' ')
    .trim() || raw;
  return { label, quant, maker: faceName(raw.toLowerCase()) };
}

export function createDevicesSection(deps: DevicesUiDeps) {
  let snap: DevicesSnapshot = { enabled: false, devices: [], tasks: [], hasDistragent: false };
  const busyIds = new Set<string>();
  let editing: (Partial<DeviceRecord> & { isNew?: boolean }) | null = null;
  let formType: 'ssh' | 'http' = 'ssh';
  const root = h('div', { class: 'dev-wrap' });

  const loadInitial = async () => {
    const s = await window.lmx.devicesState();
    if (s) {
      snap = s;
      render();
      deps.onChange();
    }
  };
  void loadInitial();

  function openForm(dev?: DeviceView) {
    if (dev) {
      formType = dev.type;
      editing = {
        ...dev,
        ssh: dev.ssh ? { ...dev.ssh } : undefined,
        http: dev.http ? { ...dev.http } : undefined,
        isNew: false,
      };
    } else {
      formType = 'ssh';
      editing = {
        isNew: true,
        type: 'ssh',
        name: '',
        hostLabel: '',
        role: 'Code Reviewer & Worker',
        capabilities: ['review', 'bugfix'],
        gpu: '',
        vramGb: 8,
        ramGb: 16,
        selectedModel: '',
        ctxSize: 32768,
        turbo: true,
        ssh: {
          user: '',
          host: '',
          interfaceAlias: '',
          hostKeyAlias: '',
          mac: '',
          identityFile: '',
          knownHostsFile: '',
          remotePort: 8080,
          localPort: 18081 + snap.devices.length,
          remoteModelDir: '$HOME/.local/share/ai-workbench/models',
          remoteLlamaBin: 'llama-server',
          remoteLdPath: '',
        },
        http: {
          baseUrl: 'http://192.168.1.50:8080/v1',
          apiKey: '',
        },
      };
    }
    render();
  }

  function renderForm(): HTMLElement | null {
    if (!editing) return null;
    const d = editing;
    const ssh = (d.ssh ??= {
      user: '',
      host: '',
      interfaceAlias: '',
      hostKeyAlias: '',
      mac: '',
      identityFile: '',
      knownHostsFile: '',
      remotePort: 8080,
      localPort: 18081 + snap.devices.length,
      remoteModelDir: '$HOME/.local/share/ai-workbench/models',
      remoteLlamaBin: 'llama-server',
      remoteLdPath: '',
    });
    const httpCfg = (d.http ??= { baseUrl: 'http://192.168.1.50:8080/v1', apiKey: '' });

    const inp = (val: string, ph: string, onSet: (v: string) => void, type = 'text') =>
      h('input', {
        class: 'dev-in',
        type,
        value: val,
        placeholder: ph,
        oninput: (e: Event) => onSet((e.target as HTMLInputElement).value),
      }) as HTMLInputElement;

    const save = async () => {
      const payload: Partial<DeviceRecord> & { name: string; type: 'ssh' | 'http' } = {
        id: d.isNew ? undefined : d.id,
        name: String(d.name ?? '').trim(),
        hostLabel: String(d.hostLabel ?? '').trim(),
        type: formType,
        role: String(d.role ?? '').trim() || 'Worker Agent',
        capabilities: Array.isArray(d.capabilities) ? d.capabilities : [],
        gpu: String(d.gpu ?? '').trim(),
        vramGb: Number(d.vramGb) || 0,
        ramGb: Number(d.ramGb) || 0,
        selectedModel: String(d.selectedModel ?? '').trim(),
        ctxSize: Number(d.ctxSize) || 32768,
        turbo: d.turbo !== false,
        ...(formType === 'ssh' ? { ssh } : { http: httpCfg }),
      };
      const res = await window.lmx.devicesSave(payload);
      if (!res) return;
      if (!res.ok) {
        deps.toast(res.error ?? 'Could not save device.');
        return;
      }
      snap = res.snapshot;
      editing = null;
      deps.toast(`Saved ${res.device?.name ?? 'device'}. Scanning…`);
      render();
      deps.onChange();
      if (res.device) {
        const probed = await window.lmx.devicesProbe(res.device.id);
        if (probed) {
          snap = probed.snapshot;
          render();
          deps.onChange();
        }
      }
    };

    return h('div', { class: 'card set-card' },
      setRow(
        d.isNew ? 'Add a remote device' : `Edit ${d.name || d.id}`,
        'Connect another GPU computer over SSH or an OpenAI-compatible LAN server.',
        select(
          [
            { value: 'ssh', label: 'SSH Machine', sub: 'Manages llama-server over SSH + local tunnel' },
            { value: 'http', label: 'HTTP Endpoint', sub: 'Any OpenAI-compatible server on your network' },
          ],
          formType,
          (v) => { formType = v as 'ssh' | 'http'; d.type = formType; render(); },
          { cls: 'sel-plain', width: 280 },
        ),
      ),
      setRow('Device name', 'Shown in Settings and when LocalMaxxer delegates tasks.', inp(d.name ?? '', 'e.g. Dell Reviewer', (v) => { d.name = v; })),
      setRow('Machine label', 'Optional hardware name (e.g. OptiPlex 790, Razer Blade 15).', inp(d.hostLabel ?? '', 'OptiPlex 790', (v) => { d.hostLabel = v; })),
      setRow('Agent role', 'Tells LocalMaxxer what kind of subtasks to send here.', inp(d.role ?? '', 'Code review, bugfix, research', (v) => { d.role = v; })),
      setRow('Capabilities', 'Comma-separated tags (e.g. review, bugfix, vision, research).', inp((d.capabilities ?? []).join(', '), 'review, bugfix', (v) => {
        d.capabilities = v.split(',').map((x) => x.trim()).filter(Boolean);
      })),
      ...(formType === 'ssh'
        ? [
            setRow('SSH user', 'Linux username on the remote machine.', inp(ssh.user, 'ainode1', (v) => { ssh.user = v; })),
            setRow('Host or IP', 'IPv4, hostname, or Ethernet IPv6 link-local address.', inp(ssh.host, '192.168.1.50 or fe80::…', (v) => { ssh.host = v; })),
            setRow('Network interface', 'Windows adapter name for IPv6 link-local (optional, e.g. Ethernet).', inp(ssh.interfaceAlias ?? '', 'Ethernet', (v) => { ssh.interfaceAlias = v; })),
            setRow('MAC address', 'Optional. Automatically finds the machine if hotspot DHCP changes its IP.', inp(ssh.mac ?? '', '38-00-25-AA-44-B6', (v) => { ssh.mac = v; })),
            setRow('SSH HostKeyAlias', 'Optional known_hosts alias.', inp(ssh.hostKeyAlias ?? '', 'workbench-dell', (v) => { ssh.hostKeyAlias = v; })),
            setRow('SSH private key', 'Optional path to key file (leave blank for default ~/.ssh).', inp(ssh.identityFile ?? '', 'Default SSH key', (v) => { ssh.identityFile = v; })),
            setRow('SSH known_hosts', 'Optional path to known_hosts file.', inp(ssh.knownHostsFile ?? '', 'Default known_hosts', (v) => { ssh.knownHostsFile = v; })),
            setRow('Remote models folder', 'Directory containing .gguf models on the remote machine.', inp(ssh.remoteModelDir, '$HOME/.local/share/ai-workbench/models', (v) => { ssh.remoteModelDir = v; })),
            setRow('Remote llama-server path', 'Binary name or directory containing llama-server.', inp(ssh.remoteLlamaBin, 'llama-server', (v) => { ssh.remoteLlamaBin = v; })),
            setRow('Remote LD_LIBRARY_PATH', 'Optional CUDA library path on the remote machine.', inp(ssh.remoteLdPath ?? '', 'Optional', (v) => { ssh.remoteLdPath = v; })),
            setRow('Ports (remote / tunnel)', 'Remote server port and local forwarded port.', h('div', { class: 'dev-ports' },
              inp(String(ssh.remotePort), '8080', (v) => { ssh.remotePort = Number(v) || 8080; }, 'number'),
              inp(String(ssh.localPort), '18081', (v) => { ssh.localPort = Number(v) || 18081; }, 'number'),
            )),
          ]
        : [
            setRow('Base URL', 'OpenAI-compatible endpoint URL (e.g. http://192.168.1.50:8080/v1).', inp(httpCfg.baseUrl, 'http://192.168.1.50:8080/v1', (v) => { httpCfg.baseUrl = v; })),
            setRow('API key', 'Optional Bearer token for authenticated endpoints.', inp(httpCfg.apiKey ?? '', 'Leave blank for local LAN', (v) => { httpCfg.apiKey = v; }, 'password')),
          ]),
      setRow('', null, h('div', { class: 'row-acts' },
        h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onclick: () => { editing = null; render(); } }, 'Cancel'),
        h('button', { class: 'btn btn-sm btn-primary', type: 'button', onclick: () => void save() }, icon('check', 14), 'Save device'),
      )),
    );
  }

  function modelChoicesFor(d: DeviceView): Choice[] {
    const out: Choice[] = [];
    const seen = new Set<string>();
    const addRemote = (m: RemoteModelInfo) => {
      if (seen.has(m.id)) return;
      seen.add(m.id);
      const parsed = formatRemoteModel(m.id);
      const subParts = [m.sizeGb ? `${m.sizeGb} GB` : '', 'Installed on this device', m.turbo ? 'Turbo drafter ready' : ''].filter(Boolean);
      out.push({
        value: m.id,
        label: parsed.label,
        tag: parsed.quant ?? (m.turbo ? 'Turbo' : undefined),
        sub: subParts.join(' · '),
        pic: () => faceOf(parsed.maker, 22),
        sees: m.vision,
      });
    };

    for (const m of d.availableModels) addRemote(m);

    // Include LocalMaxxer's own catalog models (matching its native model selector)
    for (const cm of deps.catalogModels()) {
      if (seen.has(cm.id)) continue;
      const installed = d.availableModels.find((rm) => rm.id.toLowerCase().includes(cm.id.toLowerCase().split('-')[0]));
      if (installed) continue;
      seen.add(cm.id);
      out.push({
        value: cm.id,
        label: cm.name,
        tag: cm.turbo ? 'Turbo' : undefined,
        sub: `Not downloaded on ${d.name} yet`,
        disabled: d.type === 'ssh',
        pic: () => faceOf(faceName(cm.id), 22),
        sees: !!cm.vision,
      });
    }

    if (d.selectedModel && !seen.has(d.selectedModel)) {
      const parsed = formatRemoteModel(d.selectedModel);
      out.unshift({
        value: d.selectedModel,
        label: parsed.label,
        tag: parsed.quant,
        sub: d.availableModels.length ? 'Selected model' : 'Click Scan to verify installed models',
        pic: () => faceOf(parsed.maker, 22),
      });
    }
    if (!out.length) {
      out.push({ value: '', label: 'No models scanned yet', sub: 'Click Scan to detect models on this device', disabled: true });
    }
    return out;
  }

  function renderDeviceCard(d: DeviceView): HTMLElement {
    const busy = busyIds.has(d.id) || d.status === 'loading';
    const loaded = d.status === 'loaded' || d.status === 'busy';
    const gpuName = d.hardware.gpu || d.gpu || 'Not scanned yet';
    const vramTotal = d.hardware.vramTotalGb ?? (d.vramGb || undefined);
    const ramTotal = d.hardware.ramTotalGb ?? (d.ramGb || undefined);
    const addr = d.type === 'ssh'
      ? `${d.ssh?.user ?? ''}@${d.ssh?.host ?? ''}${d.ssh?.interfaceAlias ? `%${d.ssh.interfaceAlias}` : ''} · :${d.ssh?.localPort ?? ''}`
      : (d.http?.baseUrl ?? '');

    const onProbe = async () => {
      busyIds.add(d.id);
      render();
      const res = await window.lmx.devicesProbe(d.id);
      busyIds.delete(d.id);
      if (res) {
        snap = res.snapshot;
        const fresh = snap.devices.find((x) => x.id === d.id);
        if (!res.ok && res.error) deps.toast(`${d.name}: ${res.error}`);
        else deps.toast(`${d.name}: ${fresh?.availableModels.length ?? 0} model${fresh?.availableModels.length === 1 ? '' : 's'} found.`);
      }
      render();
      deps.onChange();
    };

    const onLoadToggle = async () => {
      busyIds.add(d.id);
      render();
      const res = loaded
        ? await window.lmx.devicesUnload(d.id)
        : await window.lmx.devicesLoad(d.id, d.selectedModel);
      busyIds.delete(d.id);
      if (res) {
        snap = res.snapshot;
        if (!res.ok && res.error) deps.toast(`${d.name}: ${res.error}`);
        else deps.toast(loaded ? `Unloaded ${d.name}.` : `${d.name} is loaded and ready for parallel tasks.`);
      }
      render();
      deps.onChange();
    };

    const savePatch = async (patch: Partial<DeviceRecord>) => {
      const res = await window.lmx.devicesSave({ ...d, ...patch });
      if (res?.ok) {
        snap = res.snapshot;
        render();
        deps.onChange();
      }
    };

    const onRemove = async () => {
      const res = await window.lmx.devicesRemove(d.id);
      if (res) {
        snap = res;
        deps.toast(`Removed ${d.name}.`);
        render();
        deps.onChange();
      }
    };

    const loadSw = h('button', {
      class: `switch ${loaded ? 'on' : ''}`,
      role: 'switch',
      'aria-checked': String(loaded),
      type: 'button',
      disabled: busy,
      title: loaded ? 'Unload model and free remote GPU memory' : 'Load the selected model on this machine',
      onclick: () => void onLoadToggle(),
    }, h('span', { class: 'knob' }));

    const turboOn = d.turbo !== false;
    const turboSw = h('button', {
      class: `switch ${turboOn ? 'on' : ''}`,
      role: 'switch',
      'aria-checked': String(turboOn),
      type: 'button',
      disabled: busy || loaded,
      title: loaded ? 'Unload to change Turbo setting' : 'Use speculative drafting / Turbo when a drafter is available on this device',
      onclick: () => void savePatch({ turbo: !turboOn }),
    }, h('span', { class: 'knob' }));

    const modelChoices = modelChoicesFor(d);
    const loadedNice = d.loadedModel ? formatRemoteModel(d.loadedModel).label : null;
    const headerSub = [
      d.hostLabel || '',
      STATUS_LABEL[d.status] ?? d.status,
      loadedNice ? `Running ${loadedNice}` : addr,
    ].filter(Boolean).join(' · ');

    const headerActs = h('div', { class: 'row-acts' },
      h('button', { class: 'btn btn-sm btn-ghost', type: 'button', disabled: busy, title: 'Scan GPU, RAM, and installed models', onclick: () => void onProbe() }, busy ? h('span', { class: 'spinner-xs' }) : icon('refresh', 14), 'Scan'),
      h('button', { class: 'btn btn-sm btn-ghost', type: 'button', disabled: busy || loaded, onclick: () => openForm(d) }, 'Edit'),
      h('button', { class: 'icon-btn sm2', type: 'button', disabled: busy, title: 'Remove device', 'aria-label': `Remove ${d.name}`, onclick: () => void onRemove() }, icon('trash', 15)),
      loadSw,
    );

    const hasMemBars = d.hardware.vramTotalGb !== undefined || d.hardware.ramTotalGb !== undefined;
    const hwBlock = hasMemBars
      ? h('div', { class: 'mem-grid' },
          memBar('Graphics memory', d.hardware.vramUsedGb, d.hardware.vramTotalGb, gpuName),
          memBar('RAM', d.hardware.ramUsedGb, d.hardware.ramTotalGb, d.role || 'Remote worker'),
        )
      : h('div', { class: 'pc-strip flat' },
          pcItem('gpu', gpuName, vramTotal ? `${vramTotal} GB` : 'Not scanned'),
          pcItem('ram', ramTotal ? `${ramTotal} GB RAM` : 'RAM —', d.type.toUpperCase()),
          pcItem('agent', d.role || 'Worker', d.capabilities.slice(0, 2).join(', ') || 'Parallel agent'),
        );

    return h('div', { class: 'card set-card' },
      h('div', { class: 'set-row' },
        h('div', { class: 'set-text' },
          h('div', { class: 'set-title dev-title-line' },
            h('span', { class: `chip-dot ${loaded ? 'on' : busy ? 'loading' : 'off'}` }),
            d.name,
            d.status === 'busy' ? h('span', { class: 'badge accent' }, 'Working') : null,
          ),
          h('div', { class: 'set-sub' }, headerSub),
        ),
        headerActs,
      ),
      hwBlock,
      setRow(
        'Model',
        d.availableModels.length
          ? `${d.availableModels.length} ${d.availableModels.length === 1 ? 'model' : 'models'} installed on this device.`
          : 'Click Scan to list models on this device.',
        select(modelChoices, d.selectedModel, (v) => void savePatch({ selectedModel: v }), { cls: 'sel-plain', width: 320, disabled: busy || loaded }),
      ),
      d.type === 'ssh'
        ? setRow(
            'Context length',
            'How much conversation context this device keeps in VRAM.',
            select(
              [16384, 32768, 65536].map((n) => ({ value: String(n), label: `${ctxWord(n)} context` })),
              String(d.ctxSize || 32768),
              (v) => void savePatch({ ctxSize: Number(v) || 32768 }),
              { cls: 'sel-plain', width: 170, disabled: busy || loaded },
            ),
          )
        : null,
      setRow(
        'Turbo',
        d.hardware.draftPath
          ? 'Speculative drafter detected on this machine.'
          : 'Automatically enables speculative drafting when a drafter is present on this device.',
        turboSw,
      ),
      d.activeTasks.length
        ? h('div', { class: 'set-note dev-active-note' },
            h('span', { class: 'spinner-xs' }),
            h('span', null, d.activeTasks.map((t) => `${t.id}: ${t.prompt}`).join(' · ')),
          )
        : null,
      d.error
        ? h('div', { class: 'set-note dev-err-note' }, icon('alert', 14), d.error)
        : null,
    );
  }

  function render() {
    const local = deps.localSummary();
    const readyCount = snap.devices.filter((d) => d.status === 'loaded' || d.status === 'busy').length;

    const mainCard = h('div', { class: 'card set-card' },
      setRow(
        'Multi-device agents',
        snap.enabled
          ? `On. Each computer runs its own model manually and works in parallel with this ${PC} (no GPU pooling).`
          : `Connect other GPU computers over SSH or LAN so LocalMaxxer can delegate tasks to run side-by-side.`,
        h('button', {
          class: `switch ${snap.enabled ? 'on' : ''}`,
          role: 'switch',
          'aria-checked': String(snap.enabled),
          type: 'button',
          onclick: async () => {
            const next = await window.lmx.devicesEnabled(!snap.enabled);
            if (next) {
              snap = next;
              render();
              deps.onChange();
            }
          },
        }, h('span', { class: 'knob' })),
      ),
      ...(snap.enabled
        ? [
            setRow(
              `This ${PC} · Primary orchestrator`,
              `${local.model} · ${local.gpu} · ${local.vram} · ${local.ram}`,
              h('span', { class: `badge ${local.loaded ? 'accent' : ''}` }, local.loaded ? 'Loaded' : 'Ready'),
            ),
            setRow(
              `${snap.devices.length} remote ${snap.devices.length === 1 ? 'device' : 'devices'}`,
              `${readyCount} loaded and ready for parallel delegation.`,
              h('div', { class: 'row-acts' },
                snap.hasDistragent
                  ? h('button', {
                      class: 'btn btn-sm btn-ghost',
                      type: 'button',
                      onclick: async () => {
                        const res = await window.lmx.devicesImportDistragent();
                        if (!res) return;
                        snap = res.snapshot;
                        deps.toast(res.ok ? (res.imported ? `Synced ${res.imported} remote device${res.imported === 1 ? '' : 's'} from Distragent and started scanning.` : 'Distragent devices are already up to date.') : (res.error ?? 'Import failed.'));
                        render();
                        deps.onChange();
                      },
                    }, icon('download', 14), 'Import from Distragent')
                  : null,
                snap.devices.length > 0
                  ? h('button', {
                      class: 'btn btn-sm btn-ghost',
                      type: 'button',
                      onclick: async () => {
                        for (const d of snap.devices) busyIds.add(d.id);
                        render();
                        await Promise.all(snap.devices.map((d) => window.lmx.devicesProbe(d.id)));
                        const latest = await window.lmx.devicesState();
                        busyIds.clear();
                        if (latest) snap = latest;
                        deps.toast('Scanned all remote devices.');
                        render();
                        deps.onChange();
                      },
                    }, icon('refresh', 14), 'Scan all')
                  : null,
                h('button', {
                  class: 'btn btn-sm btn-primary',
                  type: 'button',
                  onclick: () => openForm(),
                }, icon('plus', 14), 'Add device'),
              ),
            ),
          ]
        : []),
    );

    if (!snap.enabled) {
      root.replaceChildren(mainCard);
      return;
    }

    const empty = snap.devices.length === 0 && !editing
      ? h('div', { class: 'card set-card' },
          h('div', { class: 'set-note' }, icon('info', 14), 'No remote devices added yet. Click “Add device” or “Import from Distragent” above to connect another GPU machine.'),
        )
      : null;

    root.replaceChildren(
      mainCard,
      ...(editing ? [renderForm()!] : []),
      ...(empty ? [empty] : []),
      ...snap.devices.map(renderDeviceCard),
    );
  }

  render();

  return {
    el: root,
    update(next: DevicesSnapshot) {
      snap = next;
      render();
    },
    refresh() {
      render();
    },
    snapshot() {
      return snap;
    },
    readyCount() {
      return snap.enabled ? snap.devices.filter((d) => d.status === 'loaded' || d.status === 'busy').length : 0;
    },
    busyCount() {
      return snap.enabled ? snap.devices.filter((d) => d.status === 'busy').length : 0;
    },
  };
}
