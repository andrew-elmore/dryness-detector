const { languageName } = require('../../extract');
const { simpleName } = require('../identity');
const { codebaseUses, fileUses } = require('./codebase');

const PACKAGES = ['MediatR', 'Mediator'];
const SENDS = new Set(['Send', 'Publish']);
const SENDERS = new Set(['IMediator', 'ISender', 'IPublisher']);
const HANDLERS = ['IRequestHandler', 'INotificationHandler', 'ICommandHandler', 'IQueryHandler', 'IStreamRequestHandler'];

/**
 * Whether the codebase sends requests in process to the handlers it declares, through MediatR or Mediator.
 * @param {import('./codebase').Codebase} codebase
 * @returns {boolean}
 */
function detect(codebase) {
  return codebaseUses(codebase, PACKAGES);
}

/**
 * Whether a call sends a request or event to its handler in process: Send or Publish on a mediator, a value typed or
 * named as one, in a C# file that brings the package in. The handler is the Handle method of the class that declares a
 * handler base, like IRequestHandler<Query, Envelope>, for the type of the value sent, its first argument.
 * @param {import('../../core').CallFact} fact
 * @param {{file: string, params: {name: string, type: string|null}[]}} fn
 * @param {import('./codebase').Codebase} codebase
 * @returns {{arg: number, method: string, bases: string[]}|null}
 */
function messageHandler(fact, fn, codebase) {
  if (languageName(fn.file) !== 'C#' || !SENDS.has(fact.call.name) || fact.call.path.length < 2) return null;
  if (!fileUses(codebase.files.get(fn.file), PACKAGES)) return null;
  const root = fact.call.path[fact.call.path.length - 2];
  const param = fn.params.find((item) => item.name === root);
  const typed = param && param.type ? SENDERS.has(simpleName(param.type)) : false;
  return typed || /(mediator|sender|publisher)$/i.test(root) ? { arg: 0, method: 'Handle', bases: HANDLERS } : null;
}

module.exports = { name: 'messaging', detect, messageHandler };
