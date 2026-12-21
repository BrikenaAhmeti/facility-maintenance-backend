export const apiPrefix = 'api/v1';

export function demoServedByEnabled(value = 'false') {
  if (value !== 'true' && value !== 'false')
    throw new Error('DEMO_SERVED_BY must be true or false');
  return value === 'true';
}

export function parsePort(value = '3000') {
  const port = Number(value);

  if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }

  return port;
}
