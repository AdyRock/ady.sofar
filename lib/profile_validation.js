'use strict';

const MIN_GRID_VOLTAGE = 80;
const MAX_GRID_VOLTAGE = 300;

function getGridVoltageProbe(definition)
{
	const gridGroup = definition.parameters.find((group) => group.group === 'grid');
	if (!gridGroup)
	{
		return null;
	}

	const voltage = gridGroup.items.find((item) => ['Grid_Voltage', 'Grid_Voltage_L1', 'Grid_Voltage1'].includes(item.name));
	if (!voltage || !Array.isArray(voltage.registers) || (typeof voltage.scale !== 'number'))
	{
		return null;
	}

	return {
		register: voltage.registers[0],
		scale: voltage.scale,
	};
}

function isPlausibleGridVoltage(rawValue, scale)
{
	const voltage = rawValue * scale;
	return Number.isFinite(voltage) && (voltage >= MIN_GRID_VOLTAGE) && (voltage <= MAX_GRID_VOLTAGE);
}

module.exports = {
	getGridVoltageProbe,
	isPlausibleGridVoltage,
};
