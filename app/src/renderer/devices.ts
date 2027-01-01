import { fmt, h, icon, PC } from './dom.js';
import type { DeviceRecord, DevicesSnapshot, DeviceView } from './api.js';

export interface DevicesUiDeps {
  localSummary: () => { gpu: string; vram: string; ram: string; model: string; loaded: boolean };
  toast: (msg: string) => void;
  onChange: () => void;
}

const STATUS_LABEL: Record<string, string> = {
  offline: 'Offline',
  idle: 'Unloaded',
  loading: 'Loading…',
  loaded: 'Loaded',
  busy: 'Working…',
  error: 'Error',
};

export function createDevicesSection(deps: DevicesUiDeps) {
  let snap: DevicesSnapshot = { enabled: false, devices: [], tasks: [], hasDistragent: false };
  let busyIds = new Set<string>();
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
        ssh: {
          user: '',
          host: '',
          interfaceAlias: '',
          hostKeyAlias: '',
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
    const field = (label: string, el: HTMLElement, full = false) =>
      h('label', { class: `dev-field ${full ? 'full' : ''}` }, h('span', { class: 'dev-label' }, label), el);
    const inp = (val: string, ph: string, onSet: (v: string) => void, type = 'text') =>
      h('input', {
        class: 'dev-inp',
        type,
        value: val,
        placeholder: ph,
        oninput: (e: Event) => onSet((e.target as HTMLInputElement).value),
      }) as HTMLInputElement;

    const ssh = (d.ssh ??= {
      user: '',
      host: '',
      interfaceAlias: '',
      hostKeyAlias: '',
      remotePort: 8080,
      localPort: 18081 + snap.devices.length,
      remoteModelDir: '$HOME/.local/share/ai-workbench/models',
      remoteLlamaBin: 'llama-server',
      remoteLdPath: '',
    });
    const httpCfg = (d.http ??= { baseUrl: 'http://192.168.1.50:8080/v1', apiKey: '' });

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
      deps.toast(`Saved ${res.device?.name ?? 'device'}. Click Scan to detect its models.`);
      render();
      deps.onChange();
    };

    return h('div', { class: 'card set-card dev-form' },
      h('div', { class: 'dev-form-head' },
        h('div', { class: 'dev-form-title' }, d.isNew ? 'Add remote device' : `Edit ${d.name || d.id}`),
        h('div', { class: 'dev-type-tabs' },
          h('button', {
            class: `btn btn-sm ${formType === 'ssh' ? 'btn-primary' : 'btn-ghost'}`,
            type: 'button',
            onclick: () => { formType = 'ssh'; d.type = 'ssh'; render(); },
          }, 'SSH Machine'),
          h('button', {
            class: `btn btn-sm ${formType === 'http' ? 'btn-primary' : 'btn-ghost'}`,
            type: 'button',
            onclick: () => { formType = 'http'; d.type = 'http'; render(); },
          }, 'HTTP / OpenAI Endpoint'),
        ),
      ),
      h('div', { class: 'dev-grid' },
        field('Device name', inp(d.name ?? '', 'e.g. Dell Reviewer', (v) => { d.name = v; })),
        field('Machine label', inp(d.hostLabel ?? '', 'e.g. OptiPlex 790', (v) => { d.hostLabel = v; })),
        field('Agent role', inp(d.role ?? '', 'e.g. Code Review & Bugfix', (v) => { d.role = v; })),
        field('Capabilities (comma-separated)', inp((d.capabilities ?? []).join(', '), 'review, bugfix, research, vision', (v) => {
          d.capabilities = v.split(',').map((x) => x.trim()).filter(Boolean);
        })),
        field('GPU label (optional)', inp(d.gpu ?? '', 'Auto-detected on Scan', (v) => { d.gpu = v; })),
        field('Context size', inp(String(d.ctxSize ?? 32768), '32768', (v) => { d.ctxSize = Number(v) || 32768; }, 'number')),
        ...(formType === 'ssh'
          ? [
              field('SSH user', inp(ssh.user, 'e.g. ainode1', (v) => { ssh.user = v; })),
              field('Host / IP', inp(ssh.host, 'e.g. 192.168.1.50 or fe80::...', (v) => { ssh.host = v; })),
              field('Windows IPv6 interface (optional)', inp(ssh.interfaceAlias ?? '', 'e.g. Ethernet', (v) => { ssh.interfaceAlias = v; })),
              field('SSH HostKeyAlias (optional)', inp(ssh.hostKeyAlias ?? '', 'e.g. workbench-dell', (v) => { ssh.hostKeyAlias = v; })),
              field('Remote llama-server port', inp(String(ssh.remotePort), '8080', (v) => { ssh.remotePort = Number(v) || 8080; }, 'number')),
              field('Local tunnel port', inp(String(ssh.localPort), '18081', (v) => { ssh.localPort = Number(v) || 18081; }, 'number')),
              field('Remote models folder', inp(ssh.remoteModelDir, '$HOME/.local/share/ai-workbench/models', (v) => { ssh.remoteModelDir = v; }), true),
              field('Remote llama-server path', inp(ssh.remoteLlamaBin, 'llama-server or full path', (v) => { ssh.remoteLlamaBin = v; }), true),
              field('Remote LD_LIBRARY_PATH (optional)', inp(ssh.remoteLdPath ?? '', 'Optional CUDA library path', (v) => { ssh.remoteLdPath = v; }), true),
            ]
          : [
              field('OpenAI-compatible Base URL', inp(httpCfg.baseUrl, 'http://192.168.1.50:8080/v1', (v) => { httpCfg.baseUrl = v; }), true),
              field('API Key (optional)', inp(httpCfg.apiKey ?? '', 'Leave blank for local LAN servers', (v) => { httpCfg.apiKey = v; }, 'password'), true),
            ]),
      ),
      h('div', { class: 'dev-form-acts' },
        h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onclick: () => { editing = null; render(); } }, 'Cancel'),
        h('button', { class: 'btn btn-sm btn-primary', type: 'button', onclick: () => void save() }, icon('check', 14), 'Save device'),
      ),
    );
  }

  function renderDeviceCard(d: DeviceView): HTMLElement {
    const busy = busyIds.has(d.id) || d.status === 'loading';
    const loaded = d.status === 'loaded' || d.status === 'busy';
    const gpuText = d.hardware.gpu || d.gpu || 'GPU not scanned yet';
    const vramText = d.hardware.vramTotalGb
      ? `${fmt(d.hardware.vramUsedGb ?? 0, 1)} / ${fmt(d.hardware.vramTotalGb, 1)} GB VRAM`
      : d.vramGb ? `${d.vramGb} GB VRAM` : 'VRAM —';
    const ramText = d.hardware.ramTotalGb
      ? `${fmt(d.hardware.ramUsedGb ?? 0, 1)} / ${fmt(d.hardware.ramTotalGb, 1)} GB RAM`
      : d.ramGb ? `${d.ramGb} GB RAM` : 'RAM —';
    const vramPct = d.hardware.vramTotalGb
      ? Math.min(100, Math.round(((d.hardware.vramUsedGb ?? 0) / d.hardware.vramTotalGb) * 100))
      : 0;
    const addr = d.type === 'ssh'
      ? `${d.ssh?.user ?? ''}@${d.ssh?.host ?? ''} → :${d.ssh?.localPort ?? ''}`
      : (d.http?.baseUrl ?? '');

    const onProbe = async () => {
      busyIds.add(d.id);
      render();
      const res = await window.lmx.devicesProbe(d.id);
      busyIds.delete(d.id);
      if (res) {
        snap = res.snapshot;
        if (!res.ok && res.error) deps.toast(`${d.name}: ${res.error}`);
        else deps.toast(`${d.name}: scanned (${snap.devices.find((x) => x.id === d.id)?.availableModels.length ?? 0} models found).`);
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
        else deps.toast(loaded ? `Unloaded ${d.name}.` : `${d.name} loaded and ready for parallel tasks.`);
      }
      render();
      deps.onChange();
    };

    const onModelChange = async (val: string) => {
      const res = await window.lmx.devicesSave({ ...d, selectedModel: val });
      if (res?.ok) {
        snap = res.snapshot;
        render();
      }
    };

    const onCtxChange = async (val: number) => {
      const res = await window.lmx.devicesSave({ ...d, ctxSize: val });
      if (res?.ok) {
        snap = res.snapshot;
        render();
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

    const modelOptions = [...d.availableModels];
    if (d.selectedModel && !modelOptions.some((m) => m.id === d.selectedModel)) {
      modelOptions.unshift({ id: d.selectedModel });
    }

    const modelControl = modelOptions.length > 0
      ? h('select', {
          class: 'dev-sel',
          disabled: busy || loaded,
          title: loaded ? 'Unload device first to switch models' : 'Model to load on this device',
          onchange: (e: Event) => void onModelChange((e.target as HTMLSelectElement).value),
        },
          ...modelOptions.map((m) => h('option', { value: m.id, selected: m.id === d.selectedModel }, `${m.id}${m.sizeGb ? ` (${m.sizeGb} GB)` : ''}`)),
        )
      : h('input', {
          class: 'dev-inp dev-model-inp',
          value: d.selectedModel,
          disabled: busy || loaded,
          placeholder: d.type === 'ssh' ? 'Click Scan to list GGUF models, or type filename' : 'Click Scan or type model ID',
          onchange: (e: Event) => void onModelChange((e.target as HTMLInputElement).value),
        });

    const ctxControl = h('select', {
      class: 'dev-sel dev-ctx-sel',
      disabled: busy || loaded,
      title: 'Context length on this device',
      onchange: (e: Event) => void onCtxChange(Number((e.target as HTMLSelectElement).value)),
    },
      ...[16384, 32768, 65536].map((n) => h('option', { value: String(n), selected: (d.ctxSize || 32768) === n }, `${Math.round(n / 1024)}K ctx`)),
    );

    return h('div', { class: `card set-card dev-card status-${d.status}` },
      h('div', { class: 'dev-head' },
        h('div', { class: 'dev-title-col' },
          h('div', { class: 'dev-title-row' },
            h('span', { class: `dev-dot ${d.status}` }),
            h('span', { class: 'dev-name' }, d.name),
            d.hostLabel ? h('span', { class: 'dev-sub' }, d.hostLabel) : null,
            h('span', { class: 'dev-type' }, d.type.toUpperCase()),
            h('span', { class: `dev-status ${d.status}` }, STATUS_LABEL[d.status] ?? d.status),
          ),
          h('div', { class: 'dev-addr' }, addr, d.role ? ` · ${d.role}` : ''),
        ),
        h('div', { class: 'dev-head-acts' },
          h('button', { class: 'btn btn-sm btn-ghost', type: 'button', disabled: busy, title: 'Scan GPU, RAM, and installed models on this machine', onclick: () => void onProbe() }, icon('refresh', 13), 'Scan'),
          h('button', { class: 'btn btn-sm btn-ghost', type: 'button', disabled: busy || loaded, title: loaded ? 'Unload to edit' : 'Edit device settings', onclick: () => openForm(d) }, 'Edit'),
          h('button', { class: 'icon-btn sm2', type: 'button', disabled: busy, title: 'Remove device', onclick: () => void onRemove() }, icon('trash', 14)),
        ),
      ),
      h('div', { class: 'dev-hw' },
        h('span', { class: 'dev-hw-item' }, icon('gpu', 14), gpuText),
        h('span', { class: 'dev-hw-item' }, icon('ram', 14), vramText),
        h('span', { class: 'dev-hw-item' }, icon('cpu', 14), ramText),
      ),
      d.hardware.vramTotalGb
        ? h('div', { class: 'dev-vram-bar' }, h('div', { class: 'dev-vram-fill', style: { width: `${vramPct}%` } }))
        : null,
      d.capabilities.length
        ? h('div', { class: 'dev-caps' }, ...d.capabilities.map((c) => h('span', { class: 'dev-cap' }, c)))
        : null,
      h('div', { class: 'dev-ctrl' },
        h('div', { class: 'dev-model-row' }, modelControl, d.type === 'ssh' ? ctxControl : null),
        h('button', {
          class: `btn btn-sm ${loaded ? 'btn-ghost' : 'btn-primary'}`,
          type: 'button',
          disabled: busy,
          onclick: () => void onLoadToggle(),
        }, busy ? h('span', { class: 'spinner-xs' }) : icon(loaded ? 'stop' : 'bolt', 14), loaded ? 'Unload' : d.status === 'loading' ? 'Loading…' : 'Load model'),
      ),
      loaded && d.loadedModel
        ? h('div', { class: 'dev-loaded-note' }, icon('check', 13), `Running ${d.loadedModel} — available for parallel delegation`)
        : null,
      d.activeTasks.length
        ? h('div', { class: 'dev-tasks' },
            ...d.activeTasks.map((t) => h('div', { class: 'dev-task-row' },
              h('span', { class: 'spinner-xs' }),
              h('span', { class: 'dev-task-id' }, t.id),
              h('span', { class: 'dev-task-txt' }, t.prompt),
            )),
          )
        : null,
      d.error
        ? h('div', { class: 'dev-err' }, icon('alert', 13), d.error)
        : null,
    );
  }

  function render() {
    const local = deps.localSummary();
    const readyCount = snap.devices.filter((d) => d.status === 'loaded' || d.status === 'busy').length;

    const toggleCard = h('div', { class: 'card set-card' },
      h('div', { class: 'set-row' },
        h('div', { class: 'set-row-text' },
          h('div', { class: 'set-row-label' }, 'Multi-device agents'),
          h('div', { class: 'set-row-sub' }, snap.enabled
            ? `Enabled. Each machine loads its own model manually and works in parallel with this ${PC} via the delegate tool (no GPU pooling).`
            : `Off by default. Turn on to connect additional GPU machines over SSH or LAN HTTP so LocalMaxxer can delegate work concurrently.`),
        ),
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
    );

    if (!snap.enabled) {
      root.replaceChildren(toggleCard);
      return;
    }

    const localCard = h('div', { class: 'card set-card dev-card dev-local' },
      h('div', { class: 'dev-head' },
        h('div', { class: 'dev-title-col' },
          h('div', { class: 'dev-title-row' },
            h('span', { class: `dev-dot ${local.loaded ? 'loaded' : 'idle'}` }),
            h('span', { class: 'dev-name' }, `This ${PC}`),
            h('span', { class: 'dev-type' }, 'PRIMARY'),
            h('span', { class: `dev-status ${local.loaded ? 'loaded' : 'idle'}` }, local.loaded ? 'Loaded' : 'Ready'),
          ),
          h('div', { class: 'dev-addr' }, `Primary orchestrator · ${local.model}`),
        ),
      ),
      h('div', { class: 'dev-hw' },
        h('span', { class: 'dev-hw-item' }, icon('gpu', 14), local.gpu),
        h('span', { class: 'dev-hw-item' }, icon('ram', 14), local.vram),
        h('span', { class: 'dev-hw-item' }, icon('cpu', 14), local.ram),
      ),
    );

    const toolbar = h('div', { class: 'dev-bar' },
      h('div', { class: 'dev-bar-meta' }, `${snap.devices.length} remote ${snap.devices.length === 1 ? 'machine' : 'machines'} · ${readyCount} loaded`),
      h('div', { class: 'dev-bar-acts' },
        snap.hasDistragent
          ? h('button', {
              class: 'btn btn-sm btn-ghost',
              type: 'button',
              onclick: async () => {
                const res = await window.lmx.devicesImportDistragent();
                if (!res) return;
                snap = res.snapshot;
                deps.toast(res.ok ? (res.imported ? `Imported ${res.imported} remote device${res.imported === 1 ? '' : 's'} from Distragent.` : 'All Distragent remote devices are already added.') : (res.error ?? 'Import failed.'));
                render();
                deps.onChange();
              },
            }, icon('download', 13), 'Import from Distragent')
          : null,
        snap.devices.length > 0
          ? h('button', {
              class: 'btn btn-sm btn-ghost',
              type: 'button',
              onclick: async () => {
                for (const d of snap.devices) {
                  busyIds.add(d.id);
                }
                render();
                await Promise.all(snap.devices.map((d) => window.lmx.devicesProbe(d.id)));
                const latest = await window.lmx.devicesState();
                busyIds.clear();
                if (latest) snap = latest;
                deps.toast('Finished scanning all remote devices.');
                render();
                deps.onChange();
              },
            }, icon('refresh', 13), 'Scan all')
          : null,
        h('button', {
          class: 'btn btn-sm btn-primary',
          type: 'button',
          onclick: () => openForm(),
        }, icon('plus', 14), 'Add device'),
      ),
    );

    const empty = snap.devices.length === 0 && !editing
      ? h('div', { class: 'card set-card dev-empty' },
          h('div', { class: 'dev-empty-t' }, 'No remote devices configured yet'),
          h('div', { class: 'dev-empty-s' }, 'Add another GPU PC over SSH or any OpenAI-compatible LAN server (llama-server, Ollama, LM Studio). Load models manually per device so LocalMaxxer can run tasks across machines in parallel.'),
        )
      : null;

    root.replaceChildren(
      toggleCard,
      localCard,
      toolbar,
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
