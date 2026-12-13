/* jslint node: true */

'use strict';

if (process.env.DEBUG === '1')
{
	// eslint-disable-next-line node/no-unsupported-features/node-builtins, global-require
	require('inspector').open(9229, '0.0.0.0', true);
}

const Hook = require('console-hook');

const Homey = require('homey');
const nodemailer = require('nodemailer');
const fs = require('node:fs');
const net = require('node:net');

const Scanner = require('./lib/scanner');
const Sensor = require('./lib/sensor');
const { getGridVoltageProbe, isPlausibleGridVoltage, isPlausiblePhaseLoad } = require('./lib/profile_validation');

const REGISTER_MAPS = ['sofar_lsw3', 'sofar_g3hyd', 'sofar_ktlx_g', 'sofar_hy_es', 'solis_hybrid', 'sun3p', 'deye_hybrid', 'deye_sg04lp3'];

const DEFAULT_SLAVE_ID = 1;
const DEFAULT_SOLARMAN_PORT = 8899;
const DEFAULT_MODBUS_TCP_PORT = 502;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_RETRY_COUNT = 2;
const DEFAULT_REQUEST_DELAY_MS = 100;
const CONNECTION_TEST_DELAY_MS = 5000;

class MyApp extends Homey.App
{

	/**
	 * onInit is called when the app is initialized.
	 */
	async onInit()
	{
		// Hook into the console.log so we can log to the Homey log
		this.myHook = Hook().attach((method, args) =>
		{
			// method is the console[method] string
			// args is the arguments object passed to console[method]
			let logMessage = '';
			const argsArray = Array.from(args);
			argsArray.forEach((element) =>
			{
				logMessage += this.varToString(element);
				logMessage += ' ';
			});
			this.updateLog(logMessage, method === 'log', true);
		});

		this.log('Solarman has been initialized');
		this.localPollingEnabled = false;
		this.diagLog = '';

		if (process.env.DEBUG === '1')
		{
			this.homey.settings.set('debugMode', true);
		}
		else
		{
			this.homey.settings.set('debugMode', false);
		}

		this.scannerFoundADevice = this.scannerFoundADevice.bind(this);
		this.getInverterData = this.getInverterData.bind(this);
		this.restartScannerIfNoData = this.restartScannerIfNoData.bind(this);
		this.tryRestartScanner = this.tryRestartScanner.bind(this);

		this.lastValidInverterDataAt = Date.now();
		this.lastScannerRestartAt = 0;
		this.noDataRestartMs = 5 * 60 * 1000;
		this.scannerRestartCooldownMs = 60 * 1000;
		this.noInverterScanCooldownMs = 60 * 1000;
		this.pollingIntervalMs = this.getPollingIntervalMs();

		// A pre-fix version of getModbusPort() incorrectly persisted 1 for an unset port setting - clear that artifact once
		if (this.homey.settings.get('solarmanPort') === 1)
		{
			this.homey.settings.unset('solarmanPort');
		}
		if (this.homey.settings.get('modbusTcpPort') === 1)
		{
			this.homey.settings.unset('modbusTcpPort');
		}

		// Callback for app settings changed
		// this.homey.settings.on('set', async function settingChanged(setting) {});

		this.lanSensors = [];
		this.lanSensorTimer = null;
		this.setupConnectionsTimer = null;
		this.connectionTestRunning = false;
		this.pollingBusy = false;
		this.pollingFinished = null;

		try
		{
			// Also gates the realtime log updates sent to the settings page
			this.homeyIP = await this.homey.cloud.getLocalAddress();
		}
		catch (err)
		{
			// Homey Cloud or Bridge so no LAN access
			this.homeyIP = null;
		}

		try
		{
			// Hash of the Homey ID to identify different users logs without exposing any confidential information
			this.homeyHash = this.hashCode(await this.homey.cloud.getHomeyId()).toString();
		}
		catch (err)
		{
			this.homeyHash = 'unknown';
		}

		await this.setupConnections();

		const widget = this.homey.dashboards.getWidget('energy');
		widget.registerSettingAutocompleteListener('solarDevices', async (query, settings) =>
		{
			const devices = await this.getSolarDevices({});
			return devices;
		});

		widget.registerSettingAutocompleteListener('batteryDevices', async (query, settings) =>
		{
			const devices = await this.getBatteryDevices({});
			return devices;
		});

		widget.registerSettingAutocompleteListener('gridDevices', async (query, settings) =>
		{
			const devices = await this.getGridDevices({});
			return devices;
		});

		widget.registerSettingAutocompleteListener('homeDevices', async (query, settings) =>
		{
			const devices = await this.getHomeDevices({});
			return devices;
		});

		// Callback for app settings changed
		this.homey.settings.on('set', async (setting) =>
		{
			this.homey.app.updateLog(`Setting ${setting} has changed.`, 3);

			if ((setting === 'connectionMode') || (setting === 'manualSensors'))
			{
				this.scheduleSetupConnections();
			}

			if (setting === 'pollingIntervalSeconds')
			{
				this.pollingIntervalMs = this.getPollingIntervalMs();
				this.updateLog(`Updated polling interval to ${this.pollingIntervalMs}ms`, 0);
			}
		});

		this.homey.app.updateLog('************** App has initialised. ***************');
	}

	async startLocalFetch()
	{
		if (!this.localPollingEnabled)
		{
			this.localPollingEnabled = true;
			this.getInverterData();
		}
	}

	// The settings page saves each value separately, so collapse a burst of changes into a single reconnect
	scheduleSetupConnections()
	{
		if (this.setupConnectionsTimer)
		{
			this.homey.clearTimeout(this.setupConnectionsTimer);
		}

		this.setupConnectionsTimer = this.homey.setTimeout(async () =>
		{
			this.setupConnectionsTimer = null;
			await this.setupConnections();
			this.pollNow();
		}, 2000);
	}

	// Brings the next poll forward so a settings change takes effect without waiting out the polling interval
	pollNow()
	{
		if (!this.localPollingEnabled || this.pollingBusy || this.connectionTestRunning)
		{
			return;
		}

		if (this.lanSensorTimer)
		{
			this.homey.clearTimeout(this.lanSensorTimer);
			this.lanSensorTimer = null;
		}

		this.getInverterData();
	}

	// Sets up the inverter connections according to the selected connection mode.
	// Manual mode uses only the configured manual devices. Discovery is disabled for
	// registering new devices, and manual IP addresses remain user-configured.
	async setupConnections()
	{
		for (const sensor of this.lanSensors)
		{
			sensor.close();
		}
		this.lanSensors = [];

		if (this.homey.settings.get('connectionMode') === 'manual' && this.getManualDevices().length === 0)
		{
			this.updateLog('No manual devices are configured. Switching to automatic connection mode.', 0);
			this.homey.settings.set('connectionMode', 'auto');
		}

		if (this.getConnectionMode() === 'manual')
		{
			await this.setupManualDevices();
		}

		await this.startScanner();
	}

	async setupManualDevices()
	{
		for (const sensor of this.lanSensors)
		{
			sensor.close();
		}
		this.lanSensors = [];

		const devices = this.getManualDevices();
		if (devices.length === 0)
		{
			this.updateLog('Manual connection mode is selected but no manual devices have been added', 0);
			return;
		}

		for (const device of devices)
		{
			await this.registerManualDevice(device);
		}
	}

	async registerManualDevice(device)
	{
		const { ip, serial, protocol, port, slaveId, registerMap } = device;
		if (!ip)
		{
			this.updateLog('Skipping a manual device because it has no IP address', 0);
			return;
		}

		const connectionOptions = this.getConnectionOptions(device);

		if (registerMap === 'auto')
		{
			// Older manual devices were stored without a register map, so fall back to probing for them
			this.updateLog(`Manual device ${ip} has no register map, detecting one`, 0);
			const { sensor, profileName } = await this.findSensorProfile(ip, serial, slaveId, protocol, { port, connectionOptions });
			if (sensor === null)
			{
				this.updateLog(`No register map matched manual device ${ip}`, 0);
				return;
			}

			this.updateLog(`Registered manual device ${ip} using the detected ${profileName} register map`, 0);
			this.lanSensors.push(sensor);
			return;
		}

		this.updateLog(`Registered manual device ${ip}:${port}, S.No: ${serial} (${protocol}, slave ID ${slaveId}, register map ${registerMap})`, 0);
		this.lanSensors.push(new Sensor(serial, ip, port, slaveId, registerMap, protocol, connectionOptions));
	}

	async startScanner()
	{
		if (!this.homeyIP)
		{
			this.scanner = null;
			return;
		}

		// Remove the port number
		const ip = this.homeyIP.split(':');

		if (!this.scanner)
		{
			this.scanner = new Scanner(this.homey, ip[0]);
		}

		this.updateLog('Searching for inverters on the LAN', 0);
		this.scanner.startScanning(this.scannerFoundADevice);
	}

	stopScanner()
	{
		if (this.scanner)
		{
			this.scanner.stopScanning();
			this.scanner = null;
			this.updateLog('LAN discovery has been stopped', 0);
		}
	}

	getConnectionMode()
	{
		return this.homey.settings.get('connectionMode') === 'manual' && this.getManualDevices().length > 0 ? 'manual' : 'auto';
	}

	getManualDevices()
	{
		const manualSensors = this.homey.settings.get('manualSensors');
		if (!Array.isArray(manualSensors))
		{
			return [];
		}

		return manualSensors.filter((device) => device && device.ip)
			.map((device) => this.normalizeManualDevice(device))
			.filter((device) => device.ip);
	}

	// Fills in the defaults for anything the device was stored without, including entries added by older app versions
	normalizeManualDevice(device)
	{
		const protocol = device.protocol === 'modbus_tcp' ? 'modbus_tcp' : 'solarman';
		const defaultPort = protocol === 'modbus_tcp' ? DEFAULT_MODBUS_TCP_PORT : DEFAULT_SOLARMAN_PORT;

		return {
			ip: (typeof device.ip === 'string') ? device.ip.trim() : '',
			serial: MyApp.clamp(device.serial, 0, 0, 0xFFFFFFFF),
			slaveId: MyApp.clamp(device.slaveId, DEFAULT_SLAVE_ID, 1, 247),
			protocol,
			port: MyApp.clamp(device.port, defaultPort, 1, 65535),
			registerMap: REGISTER_MAPS.includes(device.registerMap) ? device.registerMap : 'auto',
			reuseConnection: (protocol === 'modbus_tcp') ? (device.connectionReuse !== 'per_request') : false,
			retryCount: MyApp.clamp(device.retryCount, DEFAULT_RETRY_COUNT, 0, 10),
			requestDelayMs: MyApp.clamp(device.requestDelayMs, DEFAULT_REQUEST_DELAY_MS, 0, 5000),
			timeoutMs: MyApp.clamp(device.timeoutMs, DEFAULT_TIMEOUT_MS, 1000, 60000),
		};
	}

	getConnectionOptions(overrides = {})
	{
		return {
			timeoutMs: DEFAULT_TIMEOUT_MS,
			retryCount: DEFAULT_RETRY_COUNT,
			requestDelayMs: DEFAULT_REQUEST_DELAY_MS,
			// Keeping the socket open avoids a reconnect for every register map that gets tried
			reuseConnection: true,
			...overrides,
		};
	}

	static clamp(value, defaultValue, minValue, maxValue)
	{
		const number = ((value === null) || (value === undefined) || (value === '')) ? NaN : Number(value);
		if (!Number.isFinite(number))
		{
			return defaultValue;
		}

		return Math.max(minValue, Math.min(maxValue, Math.round(number)));
	}

	async scannerFoundADevice(ip, serial)
	{
		this.updateLog(`Found Inverter: IP: ${ip}, S.No: ${serial}`, 0);

		if (this.getConnectionMode() === 'manual')
		{
			// Manual mode never auto-registers devices, discovery is only used to follow IP changes
			this.updateManualDeviceIpFromDiscovery(ip, serial);
			return;
		}

		await this.registerSensor(ip, serial);

		if (this.localPollingEnabled && !this.pollingBusy && !this.connectionTestRunning && (this.lanSensorTimer === null))
		{
			this.lanSensorTimer = this.homey.setTimeout(async () =>
			{
				this.getInverterData();
			}, 1000);
		}
	}

	// Discovery must not replace an IP entered manually in the settings page.
	updateManualDeviceIpFromDiscovery(ip, serial)
	{
		// Manual devices are explicitly configured by the user. Discovery must not replace
		// a manually entered IP, otherwise a later discovery response can revert saved edits
		// to the inverter's previous address.
		this.updateLog(`Manual device IP is user-configured; ignoring discovery address ${ip} for serial ${serial}`, 0);
	}

	async getInverterData()
	{
		if (this.localPollingEnabled && !this.pollingBusy && !this.connectionTestRunning)
		{
			if (this.lanSensorTimer)
			{
				this.homey.clearTimeout(this.lanSensorTimer);
				this.lanSensorTimer = null;
			}
			this.pollingBusy = true;
			let finishPolling;
			this.pollingFinished = new Promise((resolve) => { finishPolling = resolve; });

			try
			{
				this.updateLog('Get Data');

				// make sure we have a valid inverter
				if (this.lanSensors.length === 0)
				{
					this.updateLog('No inverters found', 0);

					if (this.getConnectionMode() === 'manual')
					{
						await this.setupManualDevices();
					}
					else if (this.scanner)
					{
						this.tryRestartScanner('Restarting inverter scan because no inverters are currently registered', this.noInverterScanCooldownMs);
					}

					return;
				}

				// Loop through all the inverters and get the data
				for (const sensor of this.lanSensors)
				{
					const result = await sensor.getStatistics();

					if (result !== null)
					{
						this.lastValidInverterDataAt = Date.now();
					}

					if ((result !== null) && (result.Grid_Frequency !== 0))
					{
						// set gridVoltage to the first available of Grid_Voltage, GridPVoltage1, GridPVoltage2, GridPVoltage3 for backwards compatibility with older versions of the app and devices that don't have all 3 phases
						const gridVoltage = result.Grid_Voltage || result.Grid_Voltage1 || result.Grid_Voltage2 || result.Grid_Voltage3 || result.Grid_Voltage_L1 || result.Grid_Voltage_L2 || result.Grid_Voltage_L3;
						if (gridVoltage)
						{
							const serial = sensor.getSerial();
							this.updateLog(`Inverter data: : ${serial}, ${this.varToString(result)}`);

							const drivers = this.homey.drivers.getDrivers();
							for (const driver of Object.values(drivers))
							{
								const devices = driver.getDevices();
								for (const device of Object.values(devices))
								{
									if (device.updateLanDeviceValues)
									{
										device.updateLanDeviceValues(serial, result);
									}
								}
							}
						}
						else
						{
							const serial = sensor.getSerial();
							this.updateLog(`Inverter data: : ${serial}, ${this.varToString(result)}`);
							this.updateLog(`Missing one or more of Frequency = ${result.Grid_Frequency}, Grid_Voltage = ${gridVoltage}`, 0);
						}
					}
					else
					{
						this.updateLog('No Data');
					}
				}
			}
			catch (err)
			{
				this.updateLog(`Error getting inverter data: ${err.message}`);
			}
			finally
			{
				this.pollingBusy = false;

				if (!this.connectionTestRunning)
				{
					this.restartScannerIfNoData();
					this.lanSensorTimer = this.homey.setTimeout(async () =>
					{
						this.getInverterData();
					}, this.pollingIntervalMs);
				}
				this.pollingFinished = null;
				finishPolling();
			}
		}
	}

	getPollingIntervalMs()
	{
		const defaultSeconds = 15;
		const minSeconds = 10;
		const maxSeconds = 3600;

		const rawSetting = this.homey.settings.get('pollingIntervalSeconds');
		let pollingIntervalSeconds = Number(rawSetting);

		if (!Number.isFinite(pollingIntervalSeconds))
		{
			pollingIntervalSeconds = defaultSeconds;
		}

		pollingIntervalSeconds = Math.round(pollingIntervalSeconds);
		pollingIntervalSeconds = Math.max(minSeconds, Math.min(maxSeconds, pollingIntervalSeconds));

		if (pollingIntervalSeconds !== rawSetting)
		{
			this.homey.settings.set('pollingIntervalSeconds', pollingIntervalSeconds);
		}

		return pollingIntervalSeconds * 1000;
	}

	getModbusPort(protocol)
	{
		return protocol === 'modbus_tcp' ? DEFAULT_MODBUS_TCP_PORT : DEFAULT_SOLARMAN_PORT;
	}

	tryRestartScanner(reason, cooldownMs = this.scannerRestartCooldownMs)
	{
		if (!this.scanner)
		{
			return false;
		}

		const now = Date.now();
		const effectiveCooldownMs = Math.max(this.scannerRestartCooldownMs, cooldownMs);
		if ((now - this.lastScannerRestartAt) < effectiveCooldownMs)
		{
			const remainingMs = effectiveCooldownMs - (now - this.lastScannerRestartAt);
			this.updateLog(`Scanner restart skipped due to cooldown (${remainingMs}ms remaining). Requested reason: ${reason}`);
			return false;
		}

		this.lastScannerRestartAt = now;
		this.updateLog(reason, 0);

		try
		{
			this.scanner.startScanning(this.scannerFoundADevice);
			return true;
		}
		catch (err)
		{
			this.updateLog(`Error restarting scanner: ${err.message}`, 0);
			return false;
		}
	}

	restartScannerIfNoData()
	{
		if (!this.scanner)
		{
			return;
		}

		const now = Date.now();
		if ((now - this.lastValidInverterDataAt) < this.noDataRestartMs)
		{
			return;
		}

		this.tryRestartScanner('No inverter data received for 5 minutes, restarting scanner', this.scannerRestartCooldownMs);
	}

	// Auto mode: discovery only gives us an IP and serial, so probe for the protocol and register map
	async registerSensor(ip, serial)
	{
		for (const sensor of this.lanSensors)
		{
			// Check if this one already registered
			if (sensor.getSerial() === serial)
			{
				// Yep, found it so update the IP just incase it changed
				sensor.setHost(ip);
				return;
			}
		}

		let { sensor, profileName } = await this.findSensorProfile(ip, serial, DEFAULT_SLAVE_ID, 'solarman');

		if (sensor === null)
		{
			// Nothing matched using the Solarman V5 framing, so try plain MODBUS TCP before giving up
			this.updateLog(`Returned null.\n\nNo profile matched using the solarman protocol. Retrying discovery for ${serial} using the modbus_tcp protocol.`, 0);
			const alternateResult = await this.findSensorProfile(ip, serial, DEFAULT_SLAVE_ID, 'modbus_tcp');
			if (alternateResult.sensor !== null)
			{
				sensor = alternateResult.sensor;
				profileName = alternateResult.profileName;
				this.updateLog(`Detected the modbus_tcp protocol for inverter ${serial}.`, 0);
			}
		}

		if (sensor === null)
		{
			this.updateLog('Returned null.\n\nNo suitable inverters found', 0);
		}
		else
		{
			this.updateLog(`Successfully registered inverter with profile: ${profileName}`, 0);
			this.lanSensors.push(sensor);
		}
	}

	// Tries each known register map over a single connection that is kept open until every map has been tried
	async findSensorProfile(ip, serial, slaveId, protocol, connection = {})
	{
		const port = connection.port || this.getModbusPort(protocol);
		const connectionOptions = this.getConnectionOptions(connection.connectionOptions);
		const sensor = new Sensor(serial, ip, port, slaveId, 'sofar_lsw3', protocol, { ...connectionOptions, retryCount: 0, reuseConnection: true });

		const probe = async (register, lookupFile) =>
		{
			sensor.setRegisterMap(lookupFile);
			return this.checkRegister(sensor, register, lookupFile);
		};

		let profileName = null;

		// Try to read the grid frequency address
		this.updateLog(`Checking register 14 for grid frequency (${protocol} protocol):`, 0);

		// If sofar_lsw3 matched, also check if this could be a sun3p inverter
		// sun3p inverters may have a value at register 14 that looks like a valid frequency,
		// but their actual grid frequency is at register 609
		if (await probe(14, 'sofar_lsw3'))
		{
			profileName = 'sofar_lsw3';
			this.updateLog('Register 14 matched sofar_lsw3. Checking register 609 to verify it is not a sun3p inverter:', 0);
			if (await probe(609, 'sun3p'))
			{
				this.updateLog('Register 609 also matched sun3p. Using sun3p profile (more specific match).', 0);
				profileName = 'sun3p';
			}
			else
			{
				this.updateLog('Register 609 did not match sun3p. Confirming sofar_lsw3 profile.', 0);
			}
		}

		if (profileName === null)
		{
			this.updateLog('Returned null.\n\nChecking register 1156 for grid frequency:', 0);
			if (await probe(1156, 'sofar_g3hyd'))
			{
				profileName = 'sofar_g3hyd';
				let batteryVoltage = null;
				let batteryProbeError = null;
				for (let attempt = 1; attempt <= 2; attempt++)
				{
					try
					{
						batteryVoltage = await sensor.getRegisterValue(1540, 3);
						batteryProbeError = null;
						break;
					}
					catch (err)
					{
						batteryProbeError = err;
						this.updateLog(`Battery voltage discriminator attempt ${attempt} failed (${err.message}).`, 0);
					}
				}

				if (batteryVoltage === 0)
				{
					this.updateLog('Register 1540 reports no battery voltage. Keeping sofar_g3hyd profile because a batteryless G3/HYD system can also return zero.', 0);
				}
				else if (batteryVoltage !== null && batteryVoltage >= 300 && batteryVoltage <= 800)
				{
					this.updateLog(`Register 1540 reports battery voltage raw value ${batteryVoltage}. Confirming sofar_g3hyd profile.`, 0);
				}
				else if (batteryVoltage !== null)
				{
					this.updateLog(`Register 1540 reports implausible battery voltage raw value ${batteryVoltage}. Keeping sofar_g3hyd pending additional validation.`, 0);
				}
				else
				{
					this.updateLog(`Unable to distinguish sofar_g3hyd from sofar_ktlx_g (${batteryProbeError.message}). Keeping sofar_g3hyd profile.`, 0);
				}

				const voltageProbe = getGridVoltageProbe(sensor.inverter.parameter_definition);
				if (voltageProbe)
				{
					try
					{
						const rawVoltage = await sensor.getRegisterValue(voltageProbe.register, 3);
						if (isPlausibleGridVoltage(rawVoltage, voltageProbe.scale))
						{
							this.updateLog(`Confirmed sofar_g3hyd profile with grid voltage ${rawVoltage * voltageProbe.scale} V.`, 0);
						}
						else
						{
							this.updateLog(`sofar_g3hyd grid-voltage register ${voltageProbe.register} returned implausible value ${rawVoltage}.`, 0);
						}
					}
					catch (err)
					{
						this.updateLog(`sofar_g3hyd grid-voltage confirmation failed (${err.message}).`, 0);
					}
				}
			}
		}
		if (profileName === null)
		{
			this.updateLog('Returned null.\n\nChecking register 524 for grid frequency:', 0);
			if (await probe(524, 'sofar_hy_es')) profileName = 'sofar_hy_es';
		}
		if (profileName === null)
		{
			this.updateLog('Returned null.\n\nChecking register 33282 for grid frequency:', 0);
			if (await probe(33282, 'solis_hybrid')) profileName = 'solis_hybrid';
		}
		if (profileName === null)
		{
			this.updateLog('Returned null.\n\nChecking register 79 for Deye hybrid grid frequency:', 0);
			if (await probe(79, 'deye_hybrid')) profileName = 'deye_hybrid';
		}
		if (profileName === null)
		{
			this.updateLog('Returned null.\n\nChecking register 609 for three-phase Deye grid/load evidence:', 0);
			if (await probe(609, 'deye_sg04lp3')) profileName = 'deye_sg04lp3';
		}
		if (profileName === null)
		{
			this.updateLog('Returned null.\n\nChecking register 609 for sun3p grid frequency:', 0);
			if (await probe(609, 'sun3p')) profileName = 'sun3p';
		}
		if (profileName === null)
		{
			this.updateLog('Returned null.\n\nChecking register 1156 for grid frequency using the sofar_ktlx_g profile:', 0);
			if (await probe(1156, 'sofar_ktlx_g'))
			{
				profileName = 'sofar_ktlx_g';
				const voltageProbe = getGridVoltageProbe(sensor.inverter.parameter_definition);
				if (voltageProbe)
				{
					try
					{
						const rawVoltage = await sensor.getRegisterValue(voltageProbe.register, 3);
						if (isPlausibleGridVoltage(rawVoltage, voltageProbe.scale))
						{
							this.updateLog(`Confirmed sofar_ktlx_g profile with grid voltage ${rawVoltage * voltageProbe.scale} V.`, 0);
						}
						else
						{
							this.updateLog(`sofar_ktlx_g grid-voltage register ${voltageProbe.register} returned implausible value ${rawVoltage}.`, 0);
						}
					}
					catch (err)
					{
						this.updateLog(`sofar_ktlx_g grid-voltage confirmation failed (${err.message}).`, 0);
					}
				}
			}
		}
		if (profileName === null)
		{
			this.updateLog('Returned null.\n\nChecking register 552 for grid frequency:', 0);
			if (await probe(552, 'deye_sg04lp3')) profileName = 'deye_sg04lp3';
		}

		if (profileName === 'deye_hybrid')
		{
			const voltageProbe = getGridVoltageProbe(sensor.inverter.parameter_definition);
			try
			{
				if (!voltageProbe)
				{
					throw new Error('No grid-voltage register is defined for the profile');
				}

				const rawVoltage = await sensor.getRegisterValue(voltageProbe.register);
				if (!isPlausibleGridVoltage(rawVoltage, voltageProbe.scale))
				{
					this.updateLog(`Rejecting deye_hybrid profile: grid-voltage register ${voltageProbe.register} returned implausible value ${rawVoltage}.`, 0);
					profileName = null;
				}
				else
				{
					this.updateLog(`Confirmed deye_hybrid profile with grid voltage ${rawVoltage * voltageProbe.scale} V.`, 0);
				}
			}
			catch (err)
			{
				this.updateLog(`Rejecting deye_hybrid profile: grid-voltage confirmation failed (${err.message}).`, 0);
				profileName = null;
			}
		}

		if (profileName === 'deye_sg04lp3')
		{
			const voltageProbe = getGridVoltageProbe(sensor.inverter.parameter_definition);
			try
			{
				if (!voltageProbe)
				{
					throw new Error('No grid-voltage register is defined for the profile');
				}

				const rawVoltage = await sensor.getRegisterValue(voltageProbe.register);
				if (!isPlausibleGridVoltage(rawVoltage, voltageProbe.scale))
				{
					this.updateLog(`Rejecting deye_sg04lp3 profile: grid-voltage register ${voltageProbe.register} returned implausible value ${rawVoltage}.`, 0);
					profileName = null;
				}
				else
				{
					this.updateLog(`Confirmed deye_sg04lp3 profile with grid voltage ${rawVoltage * voltageProbe.scale} V.`, 0);
					try
					{
						const [l1, l2, l3, total] = await Promise.all([
							sensor.getRegisterValue(650, 3),
							sensor.getRegisterValue(651, 3),
							sensor.getRegisterValue(652, 3),
							sensor.getRegisterValue(653, 3),
						]);
						if (isPlausiblePhaseLoad(total, [l1, l2, l3]))
						{
							this.updateLog(`Confirmed Deye 650-653 load evidence: L1=${l1} W, L2=${l2} W, L3=${l3} W, total=${total} W.`, 0);
						}
						else
						{
							this.updateLog(`Deye 650-653 load evidence was implausible: L1=${l1} W, L2=${l2} W, L3=${l3} W, total=${total} W.`, 0);
						}
					}
					catch (err)
					{
						this.updateLog(`Unable to confirm Deye 650-653 load evidence (${err.message}).`, 0);
					}
				}
			}
			catch (err)
			{
				this.updateLog(`Rejecting deye_sg04lp3 profile: grid-voltage confirmation failed (${err.message}).`, 0);
				profileName = null;
			}
		}

		if (profileName === null)
		{
			sensor.close();
			return { sensor: null, profileName: null };
		}

		sensor.setRegisterMap(profileName);
		sensor.setConnectionOptions(connectionOptions);
		return { sensor, profileName };
	}

	async checkRegister(sensor, register, lookupFile, mbFunctionCode = 3)
	{
		try
		{
			const frequency = await sensor.getRegisterValue(register, mbFunctionCode);
			this.updateLog(`Register ${register} (${lookupFile}): Raw value = ${frequency}, Hz = ${frequency / 100}`, 0);

			if ((frequency < 4900) || (frequency > 6500))
			{
				this.updateLog(`Frequency ${frequency / 100} is not valid (out of range 49-65 Hz)`, 0);
				return false;
			}
			if ((frequency > 5100) && (frequency < 5700))
			{
				this.updateLog(`Frequency ${frequency / 100} is not valid (in excluded range 51-57 Hz)`, 0);
				return false;
			}
			this.updateLog(`Frequency ${frequency / 100} is good - MATCHED ${lookupFile}`, 0);
		}
		catch (err)
		{
			const expectedProbeMissPrefixes = [
				'Invalid MODBUS packet',
				'Invalid V5 checksum',
				'Incomplete MODBUS packet',
				'Invalid V5 packet start',
				'Empty MODBUS packet',
				`No data returned for register ${register}`,
				'Connection timeout',
			];

			if (expectedProbeMissPrefixes.some((prefix) => err.message.startsWith(prefix)))
			{
				this.updateLog(`Register ${register} (${lookupFile}): No probe match (${err.message})`, 0);
			}
			else
			{
				this.updateLog(`Register ${register} (${lookupFile}): Error reading - ${err.message}`, 0);
			}
			return false;
		}

		return true;
	}

	getDiscoveredInverters()
	{
		return this.lanSensors;
	}

	// Probing every register map can take longer than the settings page is willing to wait, so the
	// test runs in the background and streams each line to the settings page as it happens
	startConnectionTest(options = {})
	{
		if (this.connectionTestRunning)
		{
			throw new Error('A connection test is already running');
		}

		this.connectionTestRunning = true;

		this.runConnectionTest(options)
			.then(() => this.emitTestLine('', true))
			.catch((err) => this.emitTestLine(`Error: ${err.message}`, true))
			.finally(async () =>
			{
				await new Promise((resolve) => this.homey.setTimeout(resolve, CONNECTION_TEST_DELAY_MS));
				this.connectionTestRunning = false;
				this.pollNow();
			});

		return 'started';
	}

	async runConnectionTest(options)
	{
		if (this.lanSensorTimer)
		{
			this.homey.clearTimeout(this.lanSensorTimer);
			this.lanSensorTimer = null;
		}

		if (this.pollingFinished)
		{
			this.emitTestLine('Waiting for the current poll to finish...');
			await this.pollingFinished;
		}

		for (const sensor of this.lanSensors)
		{
			sensor.close();
		}

		this.emitTestLine('Waiting 5 seconds before starting the connection test...');
		await new Promise((resolve) => this.homey.setTimeout(resolve, CONNECTION_TEST_DELAY_MS));
		return this.testConnection(options);
	}

	emitTestLine(line, finished = false)
	{
		this.homey.api.realtime('ady.sofar.testresult', { line, finished });
	}

	// Runs a one-off diagnostic against a manual device definition and returns a human readable report
	async testConnection(options = {})
	{
		const device = this.normalizeManualDevice(options);
		if (!device.ip)
		{
			throw new Error('Enter the IP address of the device before testing it');
		}

		const messages = [];
		const report = (line) =>
		{
			messages.push(line);
			this.emitTestLine(line);
		};

		const label = device.protocol === 'modbus_tcp' ? 'Plain MODBUS TCP' : 'Solarman V5';
		report(`Testing ${device.ip}:${device.port} (${label}, slave ID ${device.slaveId})`);

		try
		{
			await this.testTcpSocket(device.ip, device.port, device.timeoutMs);
			report('TCP connection established');
		}
		catch (err)
		{
			report(`TCP connection failed: ${err.message}`);
			return { success: false, report: messages.join('\n') };
		}

		if ((device.protocol === 'solarman') && !device.serial)
		{
			report('A logger serial number is required for Solarman V5');
			return { success: false, report: messages.join('\n') };
		}

		let sensor = null;
		if (device.registerMap === 'auto')
		{
			report('Looking for a matching register map, this can take a while...');
			const profileResult = await this.findSensorProfile(device.ip, device.serial, device.slaveId, device.protocol, { port: device.port, connectionOptions: device });
			if (profileResult.sensor === null)
			{
				report('Connected, but no known register map responded. Check the protocol, port and Modbus slave ID.');
				return { success: false, report: messages.join('\n') };
			}

			sensor = profileResult.sensor;
			report(`Detected register map: ${profileResult.profileName}`);
		}
		else
		{
			sensor = new Sensor(device.serial, device.ip, device.port, device.slaveId, device.registerMap, device.protocol, this.getConnectionOptions(device));
			report(`Using register map: ${device.registerMap}`);
		}

		let statistics;
		try
		{
			statistics = await sensor.getStatistics();
		}
		finally
		{
			sensor.close();
		}

		if (statistics === null)
		{
			report('No inverter data could be read. Check the register map and Modbus slave ID.');
			return { success: false, report: messages.join('\n') };
		}

		const frequency = statistics.Grid_Frequency;
		report(`Read ${Object.keys(statistics).length} values${frequency ? ` (grid frequency ${frequency} Hz)` : ''}`);
		const connectionStatus = typeof sensor.getConnectionStatus === 'function'
			? sensor.getConnectionStatus()
			: 'Connected';
		const readCounts = typeof sensor.getReadCounts === 'function'
			? sensor.getReadCounts()
			: null;
		if (readCounts)
		{
			report(`Register requests: ${readCounts.successful}/${readCounts.total} succeeded`);
		}

		if (connectionStatus === 'Connected (partial)')
		{
			report('The connection is working, but only part of the register map responded.');
			report('Keep the register map and check any missing or unsupported registers before relying on these values.');
			return { success: false, report: messages.join('\n') };
		}

		report('The connection is working');

		return { success: true, report: messages.join('\n') };
	}

	async testTcpSocket(host, port, timeoutMs)
	{
		return new Promise((resolve, reject) =>
		{
			const socket = new net.Socket();
			let settled = false;

			const finish = (err) =>
			{
				if (settled)
				{
					return;
				}
				settled = true;
				socket.destroy();
				if (err)
				{
					reject(err);
					return;
				}
				resolve();
			};

			socket.setTimeout(timeoutMs);
			socket.once('timeout', () => finish(new Error(`no response from ${host}:${port} after ${timeoutMs}ms`)));
			socket.once('error', (err) => finish(new Error(err.code || err.message)));
			socket.connect(port, host, () => finish(null));
		});
	}

	getInverter(serial)
	{
		if (this.lanSensors.length > 0)
		{
			for (const inverter of this.lanSensors)
			{
				if (inverter.inverter_sn === serial)
				{
					return inverter;
				}
			}
		}

		// Check manual devices from settings
		for (const device of this.getManualDevices())
		{
			if (device.serial === serial)
			{
				return new Sensor(device.serial, device.ip, device.port, device.slaveId, device.registerMap, device.protocol, this.getConnectionOptions(device));
			}
		}

		return null;
	}

	StopReadingRegisters()
	{
		this.stopReadingRegisters = true;
	}

	async GetMultipleRegisterValues(register, count, serial)
	{
		const firstRegister = Number.parseInt(register, 10);
		const registerCount = Number.parseInt(count, 10);
		if (!Number.isInteger(firstRegister) || (firstRegister < 0) || (firstRegister > 65535))
		{
			throw new Error('Start register must be an integer between 0 and 65535');
		}
		if (!Number.isInteger(registerCount) || (registerCount < 1) || (registerCount > 1000))
		{
			throw new Error('Register count must be an integer between 1 and 1000');
		}
		if ((firstRegister + registerCount - 1) > 65535)
		{
			throw new Error('Requested register range exceeds 65535');
		}

		this.loggingRegisters = true;
		this.stopReadingRegisters = false;
		let fileData = '';

		let registerNumber = firstRegister;
		for (let i = 0; i < registerCount; i++)
		{
			try
			{
				const result = await this.GetRegisterValue(registerNumber, serial);
				const formattedResult = `${registerNumber} = ${result}\n`;
				fileData += formattedResult;
				this.homey.api.realtime('ady.sofar.regupdated', { result: formattedResult });
			}
			catch (err)
			{
				const formattedResult = `${registerNumber} = ${err.message}\n`;
				fileData += formattedResult;
				this.homey.api.realtime('ady.sofar.regupdated', { result: formattedResult });
			}
			if (this.stopReadingRegisters)
			{
				break;
			}

			if ((i % 10) === 0)
			{
				// write to the log every 10 registers to a file in the /userdata/ folder
				try
				{
					fs.appendFileSync('/userdata/register.log', fileData);
				}
				catch (err)
				{
					this.updateLog(`Error writing to file: ${err.message}`, 0);
				}
				fileData = '';
			}
			registerNumber++;
		}

		if (fileData.length > 0)
		{
			try
			{
				fs.appendFileSync('/userdata/register.log', fileData);
			}
			catch (err)
			{
				this.updateLog(`Error writing to file: ${err.message}`, 0);
			}
		}

		this.homey.api.realtime('ady.sofar.regupdated', { result: 'Finished' });
		this.loggingRegisters = false;
	}

	getRegisterLogging()
	{
		return this.loggingRegisters;
	}

	getRegisterLog()
	{
		try
		{
			return fs.readFileSync('/userdata/register.log', 'utf8');
		}
		catch (err)
		{
			// this.updateLog(`Error reading file: ${err.message}`, 0);
		}
		return '';
	}

	clearRegisterLog()
	{
		try
		{
			fs.unlinkSync('/userdata/register.log');
		}
		catch (err)
		{
			// Ignore a missing log file, report anything else
			if (err.code !== 'ENOENT')
			{
				throw err;
			}
		}
	}

	async GetRegisterValue(register, serial = null)
	{
		const registerNumber = parseInt(register, 10);
		if (!Number.isInteger(registerNumber) || (registerNumber < 0) || (registerNumber > 65535))
		{
			throw new Error('Register must be an integer between 0 and 65535');
		}

		// If a serial number is provided, try to get the value from that specific inverter
		if (serial)
		{
			const inverter = this.getInverter(serial);
			if (inverter)
			{
				return inverter.getRegisterValue(registerNumber, 3);
			}
		}

		if (this.lanSensors.length > 0)
		{
			return this.lanSensors[0].getRegisterValue(registerNumber, 3);
		}

		const manualDevices = this.getManualDevices();
		if (manualDevices.length > 0)
		{
			const device = manualDevices[0];
			const sensor = new Sensor(device.serial, device.ip, device.port, device.slaveId, device.registerMap, device.protocol, this.getConnectionOptions(device));
			return sensor.getRegisterValue(registerNumber, 3);
		}

		return 'No inverter available';
	}

	//    async onUninit() {}

	hashCode(s)
	{
		let h = 0;
		for (let i = 0; i < s.length; i++) h = Math.imul(31, h) + s.charCodeAt(i) | 0;
		return h;
	}

	varToString(source)
	{
		try
		{
			if (source === null)
			{
				return 'null';
			}
			if (source === undefined)
			{
				return 'undefined';
			}
			if (source instanceof Error)
			{
				const stack = source.stack.replace('/\\n/g', '\n');
				return `${source.message}\n${stack}`;
			}
			if (typeof (source) === 'object')
			{
				const getCircularReplacer = () =>
				{
					const seen = new WeakSet();
					return (key, value) =>
					{
						if (typeof value === 'object' && value !== null)
						{
							if (seen.has(value))
							{
								return '';
							}
							seen.add(value);
						}
						return value;
					};
				};

				return JSON.stringify(source, getCircularReplacer(), 2);
			}
			if (typeof (source) === 'string')
			{
				return source;
			}
		}
		catch (err)
		{
			this.homey.app.updateLog(`VarToString Error: ${err}`, 0);
		}

		return source.toString();
	}

	updateLog(newMessage, errorLevel = 1, fromConsole = false)
	{
		if (!fromConsole && errorLevel === 0)
		{
			this.error(newMessage);
		}

		if ((errorLevel === 0) || (((errorLevel & 1) === 1) && this.homey.settings.get('logEnabled')) || (((errorLevel & 2) === 2) && this.homey.settings.get('logNetEnabled')))
		{
			try
			{
				const nowTime = new Date(Date.now());

				this.diagLog += '\r\n* ';
				this.diagLog += nowTime.toJSON();
				this.diagLog += '\r\n';

				this.diagLog += newMessage;
				this.diagLog += '\r\n';
				if (this.diagLog.length > 60000)
				{
					this.diagLog = this.diagLog.substr(this.diagLog.length - 60000);
				}

				if (this.homeyIP)
				{
					this.homey.api.realtime('ady.sofar.logupdated', { log: this.diagLog });
				}
			}
			catch (err)
			{
				this.log(err);
			}
		}
	}

	// Send the log to the developer (not applicable to Homey cloud)
	async sendLog(body)
	{
		let tries = 5;

		let logData;
		if (body.logType === 'diag')
		{
			logData = this.diagLog;
		}

		while (tries-- > 0)
		{
			try
			{
				// create reusable transporter object using the default SMTP transport
				const transporter = nodemailer.createTransport(
					{
						host: Homey.env.MAIL_HOST, // Homey.env.MAIL_HOST,
						port: 465,
						ignoreTLS: false,
						secure: true, // true for 465, false for other ports
						auth:
						{
							user: Homey.env.MAIL_USER, // generated ethereal user
							pass: Homey.env.MAIL_SECRET, // generated ethereal password
						},
						tls:
						{
							// do not fail on invalid certs
							rejectUnauthorized: false,
						},
					},
				);

				// send mail with defined transport object
				const info = await transporter.sendMail(
					{
						from: `"Homey User" <${Homey.env.MAIL_USER}>`, // sender address
						to: Homey.env.MAIL_RECIPIENT, // list of receivers
						subject: `Sofar & Solarman ${body.logType} log (${this.homeyHash} : ${Homey.manifest.version})`, // Subject line
						text: logData, // plain text body
					},
				);

				this.updateLog(`Message sent: ${info.messageId}`);
				// Message sent: <b658f8ca-6296-ccf4-8306-87d57a0b4321@example.com>

				// Preview only available when sending through an Ethereal account
				this.log('Preview URL: ', nodemailer.getTestMessageUrl(info));
				return this.homey.__('settings.logSent', { hash: this.homeyHash });
			}
			catch (err)
			{
				this.updateLog(`Send log error: ${err.message}`, 0);
			}
		}

		return (this.homey.__('settings.logSendFailed'));
	}

	async Delay(period)
	{
		await new Promise((resolve) => this.homey.setTimeout(resolve, period));
	}

	async getSolarDevices()
	{
		// find Solar devices
		const solarDevices = [];
		const drivers = this.homey.drivers.getDrivers();
		Object.keys(drivers).forEach((driver) =>
		{
			const devices = this.homey.drivers.getDriver(driver).getDevices();
			const numDevices = devices.length;
			for (let i = 0; i < numDevices; i++)
			{
				const device = devices[i];
				// Check if the device is a solar device
				if (device.getData().type === 'panel')
				{
					solarDevices.push(device);
				}
			}
		});
		return solarDevices;
	}

	async getBatteryDevices()
	{
		// find Battery devices
		const batteryDevices = [];
		const drivers = this.homey.drivers.getDrivers();
		Object.keys(drivers).forEach((driver) =>
		{
			const devices = this.homey.drivers.getDriver(driver).getDevices();
			const numDevices = devices.length;
			for (let i = 0; i < numDevices; i++)
			{
				const device = devices[i];
				// Check if the device is a battery device
				if (device.getData().type === 'battery')
				{
					batteryDevices.push(device);
				}
			}
		});
		return batteryDevices;
	}

	async getGridDevices()
	{
		// find Grid devices
		const gridDevices = [];
		const drivers = this.homey.drivers.getDrivers();
		Object.keys(drivers).forEach((driver) =>
		{
			const devices = this.homey.drivers.getDriver(driver).getDevices();
			const numDevices = devices.length;
			for (let i = 0; i < numDevices; i++)
			{
				const device = devices[i];
				// Check if the device is a grid device
				if (device.getData().type === 'grid')
				{
					gridDevices.push(device);
				}
			}
		});
		return gridDevices;
	}

	async getHomeDevices()
	{
		// find Home devices
		const homeDevices = [];
		const drivers = this.homey.drivers.getDrivers();
		Object.keys(drivers).forEach((driver) =>
		{
			const devices = this.homey.drivers.getDriver(driver).getDevices();
			const numDevices = devices.length;
			for (let i = 0; i < numDevices; i++)
			{
				const device = devices[i];
				// Check if the device is a home device
				if (device.getData().type === 'inverter')
				{
					homeDevices.push(device);
				}
			}
		});
		return homeDevices;
	}

	getDeviceById(driver, deviceId)
	{
		return this.homey.drivers.getDriver(driver).getDevices().find((device) => device.__id === deviceId);
	}

	getWidgetEnergyValues(solarDeviceId, batteryDeviceId, gridDeviceId, homeDeviceId)
	{
		const solarDevice = solarDeviceId ? this.getDeviceById('solar_panel', solarDeviceId) : null;
		const batteryDevice = batteryDeviceId ? this.getDeviceById('battery', batteryDeviceId) : null;
		const gridDevice = gridDeviceId ? this.getDeviceById('grid', gridDeviceId) : null;
		const homeDevice = homeDeviceId ? this.getDeviceById('summary', homeDeviceId) : null;

		const retRetval = {};
		if (solarDevice)
		{
			retRetval.solar = {};
			retRetval.solar.power = solarDevice.getCapabilityValue('measure_power');
			retRetval.solar.export = solarDevice.getCapabilityValue('meter_power.today');
		}

		if (batteryDevice)
		{
			retRetval.battery = {};
			retRetval.battery.power = batteryDevice.getCapabilityValue('measure_power');
			retRetval.battery.import = batteryDevice.getCapabilityValue('meter_power.charge_today');
			retRetval.battery.export = batteryDevice.getCapabilityValue('meter_power.discharge_today');
			retRetval.battery.level = batteryDevice.getCapabilityValue('measure_battery');
		}

		if (gridDevice)
		{
			retRetval.grid = {};
			retRetval.grid.power = gridDevice.getCapabilityValue('measure_power');
			retRetval.grid.import = gridDevice.getCapabilityValue('meter_power.today_import');
			retRetval.grid.export = gridDevice.getCapabilityValue('meter_power.today_export');
		}

		if (homeDevice)
		{
			retRetval.home = {};
			retRetval.home.power = homeDevice.getCapabilityValue('measure_power.consumption');
			retRetval.home.import = homeDevice.getCapabilityValue('meter_power.today_consumption');
		}

		return retRetval;
	}

}

module.exports = MyApp;
