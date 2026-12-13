'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const device = { ip: '192.168.1.20', serial: 1234567890, registerMap: 'sofar_ktlx_g' };

function makeApp(settings, Sensor)
{
	const filename = path.resolve(__dirname, '../app.js');
	const module = { exports: {} };
	vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
		module,
		process: { env: {} },
		require(name)
		{
			if (name === 'homey') return { App: function App() {} };
			if (name === './lib/sensor' && Sensor) return Sensor;
			return {};
		},
	}, { filename });
	const App = module.exports;
	const app = new App();
	app.homey = { settings: {
		get: (key) => settings[key],
		set: (key, value) => { settings[key] = value; },
	} };
	app.lanSensors = [];
	app.updateLog = () => {};
	return app;
}

function makeSettings(settings, delayedKey)
{
	const elements = new Map();
	function element(id)
	{
		if (!elements.has(id))
		{
			const listeners = {};
			elements.set(id, {
				value: '',
style: {},
selectedIndex: -1,
checked: false,
disabled: false,
				addEventListener: (event, listener) => { listeners[event] = listener; },
				fire: (event) => listeners[event]({ preventDefault() {} }),
				add() {},
				click() {},
			});
		}
		return elements.get(id);
	}
	const radios = [element('connectionModeAuto'), element('connectionModeManual')];
	radios[0].value = 'auto';
	radios[1].value = 'manual';
	const alerts = [];
	const writes = [];
	let failKey;
	let delayedRead;
	const homey = {
		__: (key) => key,
		get(key, callback)
		{
			if (key === delayedKey) delayedRead = () => callback(null, settings[key]);
			else callback(null, settings[key]);
		},
		set(key, value, callback)
		{
			writes.push(key);
			if (key === failKey) return callback(new Error(`Cannot save ${key}`));
			settings[key] = value;
			return callback(null);
		},
		alert: (message) => alerts.push(message),
		api() {},
		on() {},
		ready() {},
	};
	const document = {
		getElementById: element,
		getElementsByName: () => radios,
		querySelector: () => ({}),
		createElement: () => ({}),
	};
	const filename = path.resolve(__dirname, '../settings/index.html');
	const html = fs.readFileSync(filename, 'utf8');
	const script = /<script type="text\/javascript">([\s\S]*?)<\/script>/.exec(html)[1];
	const context = vm.createContext({
		document,
		busy_indicator: class {

 show() {} hide() {}

},
	});
	vm.runInContext(script, context, { filename });
	context.onHomeyReady(homey);
	return {
		element,
radios,
alerts,
writes,
html,
		finishRead: () => delayedRead(),
		fail: (key) => { failKey = key; },
	};
}

function deferred()
{
	let resolve;
	const promise = new Promise((done) => { resolve = done; });
	return { promise, resolve };
}

function makePollingApp()
{
	const app = makeApp({});
	let nextTimer = 0;
	let now = 0;
	const timers = new Map();
	app.homey.setTimeout = (callback, delay) =>
	{
		const id = ++nextTimer;
		timers.set(id, { callback, due: now + delay });
		return id;
	};
	app.homey.clearTimeout = (id) => timers.delete(id);
	app.localPollingEnabled = true;
	app.pollingBusy = false;
	app.pollingFinished = null;
	app.connectionTestRunning = false;
	app.lanSensorTimer = null;
	app.pollingIntervalMs = 10000;
	app.restartScannerIfNoData = () => {};
	const advance = (milliseconds) =>
	{
		now += milliseconds;
		for (const [id, timer] of timers)
		{
			if (timer.due <= now)
			{
				timers.delete(id);
				timer.callback();
			}
		}
	};
	return { app, timers, advance };
}

test('connection test waits for an active poll, closes its socket and resumes polling', async () =>
{
	const { app, timers, advance } = makePollingApp();
	const firstPoll = deferred();
	const testResult = deferred();
	const events = [];
	let polls = 0;
	app.lanSensors = [{
		getStatistics: () =>
		{
			polls++;
			events.push('poll');
			return polls === 1 ? firstPoll.promise : Promise.resolve(null);
		},
		close: () => events.push('close'),
	}];
	app.emitTestLine = (line, finished) => events.push(finished ? 'finished' : line);
	app.testConnection = () =>
	{
		events.push('test');
		return testResult.promise;
	};

	const poll = app.getInverterData();
	app.startConnectionTest(device);
	await app.getInverterData();
	assert.equal(polls, 1);
	assert.deepEqual(events, ['poll', 'Waiting for the current poll to finish...']);

	firstPoll.resolve(null);
	await poll;
	await new Promise(setImmediate);
	assert.deepEqual(events, ['poll', 'Waiting for the current poll to finish...', 'close', 'Waiting 5 seconds before starting the connection test...']);
	advance(4999);
	await new Promise(setImmediate);
	assert.equal(events.includes('test'), false);
	app.pollNow();
	assert.equal(polls, 1);
	advance(1);
	await new Promise(setImmediate);
	assert.equal(events[events.length - 1], 'test');

	testResult.resolve();
	await new Promise(setImmediate);
	assert.equal(events[events.length - 1], 'finished');
	advance(4999);
	await new Promise(setImmediate);
	app.pollNow();
	assert.equal(polls, 1);
	advance(1);
	await new Promise(setImmediate);
	assert.equal(events[events.length - 1], 'poll');
	assert.equal(polls, 2);
	assert.equal(timers.size, 1);
});

test('connection test cancels a scheduled poll and resumes after an error', async () =>
{
	const { app, timers, advance } = makePollingApp();
	const testResult = deferred();
	const events = [];
	app.lanSensors = [{
		getStatistics: async () => { events.push('poll'); return null; },
		close: () => events.push('close'),
	}];
	app.emitTestLine = (line, finished) => events.push(finished ? line : 'message');
	app.testConnection = async () =>
	{
		await testResult.promise;
		throw new Error('test failed');
	};
	app.lanSensorTimer = app.homey.setTimeout(() => events.push('stale timer'), 10000);
	app.startConnectionTest(device);
	assert.equal(timers.size, 1);
	assert.deepEqual(events, ['close', 'message']);
	assert.throws(() => app.startConnectionTest(device), /already running/);

	advance(5000);
	await new Promise(setImmediate);
	testResult.resolve();
	await new Promise(setImmediate);
	assert.deepEqual(events, ['close', 'message', 'Error: test failed']);
	advance(4999);
	await new Promise(setImmediate);
	assert.equal(app.connectionTestRunning, true);
	advance(1);
	await new Promise(setImmediate);
	assert.deepEqual(events, ['close', 'message', 'Error: test failed', 'poll']);
	assert.equal(app.connectionTestRunning, false);
	assert.equal(timers.size, 1);
});

test('polling does not start twice while a poll is active', async () =>
{
	const { app, timers } = makePollingApp();
	const result = deferred();
	let polls = 0;
	app.lanSensors = [{ getStatistics: () => { polls++; return result.promise; } }];

	const poll = app.getInverterData();
	await app.getInverterData();
	assert.equal(polls, 1);
	result.resolve(null);
	await poll;
	assert.equal(timers.size, 1);
});

test('connection test closes its sensor when statistics fail', async () =>
{
	let closed = false;
	function Sensor()
	{
		return {
			getStatistics: async () => { throw new Error('read failed'); },
			close: () => { closed = true; },
		};
	}
	const app = makeApp({}, Sensor);
	app.emitTestLine = () => {};
	app.testTcpSocket = async () => {};
	await assert.rejects(app.testConnection(device), /read failed/);
	assert.equal(closed, true);
});

test('connection test reports complete register-map reads as successful', async () =>
{
	function Sensor()
	{
		return {
			getStatistics: async () => ({ Grid_Frequency: 50.01 }),
			getConnectionStatus: () => 'Connected',
			close: () => {},
		};
	}
	const app = makeApp({}, Sensor);
	const lines = [];
	app.emitTestLine = (line) => lines.push(line);
	app.testTcpSocket = async () => {};

	const result = await app.testConnection(device);

	assert.equal(result.success, true);
	assert.match(result.report, /Read 1 values \(grid frequency 50\.01 Hz\)/);
	assert.match(result.report, /The connection is working/);
});

test('connection test reports partial register-map reads without claiming full success', async () =>
{
	function Sensor()
	{
		return {
			getStatistics: async () => ({ Grid_Frequency: 49.98 }),
			getConnectionStatus: () => 'Connected (partial)',
			getReadCounts: () => ({ successful: 1, total: 12 }),
			close: () => {},
		};
	}
	const app = makeApp({}, Sensor);
	app.emitTestLine = () => {};
	app.testTcpSocket = async () => {};

	const result = await app.testConnection(device);

	assert.equal(result.success, false);
	assert.match(result.report, /Read 1 values \(grid frequency 49\.98 Hz\)/);
	assert.match(result.report, /Register requests: 1\/12 succeeded/);
	assert.match(result.report, /only part of the register map responded/);
	assert.doesNotMatch(result.report, /The connection is working\n/);
});

test('backend uses Automatic unless Manual has a usable device', () =>
{
	for (const manualSensors of [undefined, [], [null, {}, { ip: '   ' }, { ip: 123 }]])
	{
		assert.equal(makeApp({ connectionMode: 'manual', manualSensors }).getConnectionMode(), 'auto');
	}
	assert.equal(makeApp({ connectionMode: 'manual', manualSensors: [device] }).getConnectionMode(), 'manual');
	assert.equal(makeApp({ connectionMode: 'auto', manualSensors: [device] }).getConnectionMode(), 'auto');
});

test('connection setup persists Automatic for an empty Manual list and starts discovery', async () =>
{
	const settings = { connectionMode: 'manual', manualSensors: [] };
	const app = makeApp(settings);
	let scanned = false;
	app.startScanner = async () => { scanned = true; };
	app.setupManualDevices = async () => assert.fail('Empty manual list must not suppress discovery');
	await app.setupConnections();
	assert.equal(settings.connectionMode, 'auto');
	assert.equal(scanned, true);
});

test('connection setup registers manual devices before starting discovery', async () =>
{
	const app = makeApp({ connectionMode: 'manual', manualSensors: [device] });
	const calls = [];
	app.setupManualDevices = async () => calls.push('manual');
	app.startScanner = async () => calls.push('scanner');
	await app.setupConnections();
	assert.deepEqual(calls, ['manual', 'scanner']);
});

test('discovery never overwrites a manually configured IP address', () =>
{
	const settings = {
		connectionMode: 'manual',
		manualSensors: [{ ...device, ip: '192.168.1.20' }],
	};
	const app = makeApp(settings);
	app.updateManualDeviceIpFromDiscovery('192.168.1.99', device.serial);
	assert.equal(settings.manualSensors[0].ip, '192.168.1.20');
});

test('mode control is on Manual Devices and empty lists disable Manual regardless of read order', () =>
{
	for (const delayedKey of ['connectionMode', 'manualSensors'])
	{
		const ui = makeSettings({ connectionMode: 'manual', manualSensors: [] }, delayedKey);
		ui.finishRead();
		assert.equal(ui.radios[0].checked, true);
		assert.equal(ui.radios[1].disabled, true);
		assert.equal(ui.element('connectionModeStatus').textContent, 'settings.connectionModeEmpty');
		assert.ok(ui.html.indexOf('id="devices"') < ui.html.indexOf('id="connectionModeAuto"'));
		assert.ok(ui.html.indexOf('id="connectionModeAuto"') < ui.html.indexOf('id="manualDevices"'));
	}
});

test('saved manual devices remain selected regardless of settings read order', () =>
{
	for (const delayedKey of ['connectionMode', 'manualSensors'])
	{
		const ui = makeSettings({ connectionMode: 'manual', manualSensors: [device] }, delayedKey);
		ui.finishRead();
		assert.equal(ui.radios[1].checked, true);
		assert.equal(ui.radios[1].disabled, false);
	}
});

test('invalid stored devices do not enable Manual in the settings page', () =>
{
	const ui = makeSettings({ connectionMode: 'manual', manualSensors: [null, {}, { ip: '   ' }, { ip: 123 }] });
	assert.equal(ui.radios[0].checked, true);
	assert.equal(ui.radios[1].disabled, true);
});

test('adding and editing devices selects Manual automatically', () =>
{
	for (const editing of [false, true])
	{
		const settings = { connectionMode: 'auto', manualSensors: editing ? [device] : [] };
		const ui = makeSettings(settings);
		if (editing)
		{
			ui.element('manualDevices').selectedIndex = 0;
			ui.element('editDevice').fire('click');
		}
		else ui.element('addDevice').fire('click');
		ui.element('dialogIp').value = device.ip;
		ui.element('dialogSerial').value = String(device.serial);
		ui.element('dialogProtocol').value = 'solarman';
		ui.element('dialogRegisterMap').value = device.registerMap;
		ui.element('dialogSave').fire('click');
		assert.equal(settings.connectionMode, 'manual');
		assert.equal(settings.manualSensors.length, 1);
		assert.equal(settings.manualSensors[0].registerMap, 'sofar_ktlx_g');
		assert.equal(ui.radios[1].checked, true);
		assert.equal(ui.element('connectionModeStatus').textContent, 'settings.connectionModeActive');
		assert.deepEqual(ui.writes, ['manualSensors', 'connectionMode']);
	}
});

test('deleting devices preserves the current mode until the last device is removed', () =>
{
	for (const connectionMode of ['auto', 'manual'])
	{
		const settings = { connectionMode, manualSensors: [device, { ...device, ip: '192.168.1.21' }] };
		const ui = makeSettings(settings);
		ui.element('manualDevices').selectedIndex = 0;
		ui.element('removeDevice').fire('click');
		assert.equal(settings.connectionMode, connectionMode);
		ui.element('manualDevices').selectedIndex = 0;
		ui.element('removeDevice').fire('click');
		assert.equal(settings.connectionMode, 'auto');
		assert.equal(ui.radios[0].checked, true);
		assert.equal(ui.radios[1].disabled, true);
	}
});

test('mode changes save immediately and polling Save does not overwrite the mode', () =>
{
	const settings = { connectionMode: 'manual', manualSensors: [device] };
	const ui = makeSettings(settings);
	ui.radios[0].checked = true;
	ui.radios[1].checked = false;
	ui.radios[0].fire('change');
	assert.equal(settings.connectionMode, 'auto');
	assert.equal(settings.manualSensors.length, 1);
	assert.equal(ui.element('connectionModeStatus').textContent, 'settings.connectionModeInactive');
	ui.element('pollingIntervalSeconds').value = '30';
	ui.element('saveSettings').fire('click');
	assert.equal(settings.pollingIntervalSeconds, 30);
	assert.deepEqual(ui.writes, ['connectionMode', 'pollingIntervalSeconds']);
});

test('failed mode changes restore the saved selection and report the error', () =>
{
	const settings = { connectionMode: 'auto', manualSensors: [device] };
	const ui = makeSettings(settings);
	ui.fail('connectionMode');
	ui.radios[0].checked = false;
	ui.radios[1].checked = true;
	ui.radios[1].fire('change');
	assert.equal(settings.connectionMode, 'auto');
	assert.equal(ui.radios[0].checked, true);
	assert.match(ui.alerts[0].message, /Cannot save connectionMode/);
});

test('failed device saves do not change mode or close the edit dialog', () =>
{
	const settings = { connectionMode: 'auto', manualSensors: [device] };
	const ui = makeSettings(settings);
	ui.element('manualDevices').selectedIndex = 0;
	ui.element('editDevice').fire('click');
	ui.fail('manualSensors');
	ui.element('dialogSave').fire('click');
	assert.equal(settings.connectionMode, 'auto');
	assert.equal(ui.element('addDeviceDialog').className, 'dialog_div show');
	assert.deepEqual(ui.writes, ['manualSensors']);
	assert.match(ui.alerts[0].message, /Cannot save manualSensors/);
});

test('failed automatic activation leaves the saved device visible and reports the failure', () =>
{
	const settings = { connectionMode: 'auto', manualSensors: [device] };
	const ui = makeSettings(settings);
	ui.element('manualDevices').selectedIndex = 0;
	ui.element('editDevice').fire('click');
	ui.element('dialogRegisterMap').value = 'sofar_hy_es';
	ui.fail('connectionMode');
	ui.element('dialogSave').fire('click');
	assert.equal(settings.connectionMode, 'auto');
	assert.equal(settings.manualSensors[0].registerMap, 'sofar_hy_es');
	assert.equal(ui.element('connectionModeStatus').textContent, 'settings.connectionModeInactive');
	assert.equal(ui.element('addDeviceDialog').className, 'dialog_div show');
	assert.match(ui.alerts[0].message, /Cannot save connectionMode/);
});
