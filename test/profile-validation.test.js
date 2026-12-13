'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { getGridVoltageProbe, isPlausibleGridVoltage, isPlausiblePhaseLoad } = require('../lib/profile_validation');
const deyeSg04lp3 = require('../lib/deye_sg04lp3.json');
const MyApp = require('../app');
const Sensor = require('../lib/sensor');

describe('Sofar profile confirmation', () =>
{
	test('keeps sofar_g3hyd when register 1540 reports zero battery voltage', async () =>
	{
		const originalGetRegisterValue = Sensor.prototype.getRegisterValue;
		const originalClose = Sensor.prototype.close;
		const reads = [];

		Sensor.prototype.getRegisterValue = async function getRegisterValue(register)
		{
			reads.push(register);
			if (register === 1156)
			{
				return 4998;
			}
			if (register === 1540)
			{
				return 0;
			}
			throw new Error('Invalid MODBUS packet');
		};
		Sensor.prototype.close = () => {};

		try
		{
			const app = Object.create(MyApp.prototype);
			app.updateLog = () => {};
			const result = await app.findSensorProfile('127.0.0.1', 123456789, 1, 'solarman');
			assert.strictEqual(result.profileName, 'sofar_g3hyd');
			assert.ok(reads.includes(1540));
		}
		finally
		{
			Sensor.prototype.getRegisterValue = originalGetRegisterValue;
			Sensor.prototype.close = originalClose;
		}
	});
});

describe('Deye profile confirmation', () =>
{
	test('uses the mapped phase-one grid-voltage register', () =>
	{
		assert.deepStrictEqual(getGridVoltageProbe(deyeSg04lp3), { register: 598, scale: 0.1 });
	});

	test('accepts plausible grid voltage and rejects absent or impossible values', () =>
	{
		assert.strictEqual(isPlausibleGridVoltage(2300, 0.1), true);
		assert.strictEqual(isPlausibleGridVoltage(800, 0.1), true);
		assert.strictEqual(isPlausibleGridVoltage(0, 0.1), false);
		assert.strictEqual(isPlausibleGridVoltage(8583, 0.1), false);
	});

	test('accepts consistent three-phase load evidence', () =>
	{
		assert.strictEqual(isPlausiblePhaseLoad(600, [100, 200, 300]), true);
		assert.strictEqual(isPlausiblePhaseLoad(600, [100, 100, 100]), false);
		assert.strictEqual(isPlausiblePhaseLoad(0, [0, 0, 0]), true);
		assert.strictEqual(isPlausiblePhaseLoad(-1, [0, 0, 0]), true);
		assert.strictEqual(isPlausiblePhaseLoad(NaN, [100, 200, 300]), false);
	});

	test('detects the three-phase Deye SG04LP3 map using 609 and 650-653 evidence', async () =>
	{
		const originalGetRegisterValue = Sensor.prototype.getRegisterValue;
		const originalClose = Sensor.prototype.close;
		const reads = [];

		Sensor.prototype.getRegisterValue = async function getRegisterValue(register)
		{
			reads.push(register);
			if (register === 609)
			{
				return 4998;
			}
			if (register === 598)
			{
				return 2300;
			}
			if (register === 650)
			{
				return 100;
			}
			if (register === 651)
			{
				return 200;
			}
			if (register === 652)
			{
				return 300;
			}
			if (register === 653)
			{
				return 600;
			}
			throw new Error('Invalid MODBUS packet');
		};
		Sensor.prototype.close = () => {};

		try
		{
			const app = Object.create(MyApp.prototype);
			app.updateLog = () => {};
			const result = await app.findSensorProfile('127.0.0.1', 123456789, 1, 'solarman');
			assert.strictEqual(result.profileName, 'deye_sg04lp3');
			assert.ok(reads.includes(609));
			assert.ok(reads.includes(598));
			assert.ok(reads.includes(650));
			assert.ok(reads.includes(653));
		}
		finally
		{
			Sensor.prototype.getRegisterValue = originalGetRegisterValue;
			Sensor.prototype.close = originalClose;
		}
	});

	test('detects and confirms the Deye hybrid map using register 79 and grid voltage', async () =>
	{
		const originalGetRegisterValue = Sensor.prototype.getRegisterValue;
		const originalClose = Sensor.prototype.close;
		const reads = [];

		Sensor.prototype.getRegisterValue = async function getRegisterValue(register)
		{
			reads.push(register);
			if (register === 79)
			{
				return 4998;
			}
			if (register === 150)
			{
				return 2300;
			}
			throw new Error('Invalid MODBUS packet');
		};
		Sensor.prototype.close = () => {};

		try
		{
			const app = Object.create(MyApp.prototype);
			app.updateLog = () => {};
			const result = await app.findSensorProfile('127.0.0.1', 123456789, 1, 'solarman');
			assert.strictEqual(result.profileName, 'deye_hybrid');
			assert.ok(reads.includes(79));
			assert.ok(reads.includes(150));
		}
		finally
		{
			Sensor.prototype.getRegisterValue = originalGetRegisterValue;
			Sensor.prototype.close = originalClose;
		}
	});

	test('confirms Deye frequency matches with plausible grid voltage only', async () =>
	{
		const originalGetRegisterValue = Sensor.prototype.getRegisterValue;
		const originalClose = Sensor.prototype.close;
		const reads = [];
		let rawVoltage = 8583;
		Sensor.prototype.getRegisterValue = async function getRegisterValue(register)
		{
			reads.push(register);
			if (register === 552)
			{
				return 5787;
			}
			if (register === 598)
			{
				return rawVoltage;
			}
			throw new Error('Invalid MODBUS packet');
		};
		Sensor.prototype.close = () => {};

		try
		{
			const app = Object.create(MyApp.prototype);
			app.updateLog = () => {};
			const result = await app.findSensorProfile('127.0.0.1', 123456789, 1, 'solarman');
			assert.strictEqual(result.profileName, null);
			assert.strictEqual(result.sensor, null);
			assert.ok(reads.includes(598));

			rawVoltage = 2300;
			const confirmed = await app.findSensorProfile('127.0.0.1', 123456789, 1, 'solarman');
			assert.strictEqual(confirmed.profileName, 'deye_sg04lp3');
			assert.ok(confirmed.sensor);
			confirmed.sensor.close();
		}
		finally
		{
			Sensor.prototype.getRegisterValue = originalGetRegisterValue;
			Sensor.prototype.close = originalClose;
		}
	});
});
