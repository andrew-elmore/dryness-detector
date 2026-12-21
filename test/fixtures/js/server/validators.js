class ValidationError extends Error {
  /**
   * @param {string[]} problems
   */
  constructor(problems) {
    super(problems.join('; '));
    this.problems = problems;
  }
}

/**
 * Throws when an order body is not usable.
 * @param {object} body
 * @returns {object}
 */
function validateOrder(body) {
  const problems = [];
  if (!body || typeof body !== 'object') throw new ValidationError(['body must be an object']);
  if (!Number.isInteger(body.customerId)) problems.push('customerId must be an integer');
  if (!Array.isArray(body.lines) || !body.lines.length) problems.push('lines must be a non-empty list');
  if (problems.length) throw new ValidationError(problems);
  return body;
}

/**
 * Throws when a customer body is not usable.
 * @param {object} body
 * @returns {object}
 */
function validateCustomer(body) {
  const problems = [];
  if (!body || typeof body !== 'object') throw new ValidationError(['body must be an object']);
  if (typeof body.name !== 'string' || !body.name.trim()) problems.push('name is required');
  if (typeof body.email !== 'string' || !body.email.includes('@')) problems.push('email is not valid');
  if (problems.length) throw new ValidationError(problems);
  return body;
}

module.exports = { ValidationError, validateOrder, validateCustomer };
