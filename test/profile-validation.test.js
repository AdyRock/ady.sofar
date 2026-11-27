'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { getGridVoltageProbe, isPlausibleGridVoltage } = require('../lib/profile_validation');
const deyeSg04lp3 = require('../lib/deye_sg04lp3.json');
const MyApp = require('../app');
const Sensor = require('../lib/sensor');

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
