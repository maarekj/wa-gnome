// Choix de la version annoncée et texte des refus de connexion.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chooseVersion, failureText, parseVersion } from './connection.ts';

void describe('connexion', () => {
  void it('version : WhatsApp Web, sinon la plus récente connue', () => {
    const web = [2, 3000, 1056670190] as const;
    const saved = [2, 3000, 1050000000] as const;
    const baileys = [2, 3000, 1043857760] as const;
    assert.deepEqual(chooseVersion(web, saved, baileys), web);
    assert.deepEqual(chooseVersion(null, saved, baileys), saved);
    assert.deepEqual(chooseVersion(null, baileys, saved), saved);
    assert.deepEqual(chooseVersion(null, null, baileys), baileys);
    assert.equal(chooseVersion(null, null, null), null);
  });

  void it('version gardée en base : lue ou ignorée', () => {
    assert.deepEqual(parseVersion('[2,3000,1056670190]'), [2, 3000, 1056670190]);
    assert.equal(parseVersion(null), null);
    assert.equal(parseVersion('{'), null);
    assert.equal(parseVersion('[2,3000]'), null);
    assert.equal(parseVersion('[2,"a",3]'), null);
  });

  void it('refus : code et explication', () => {
    assert.equal(failureText('Connection Failure', 405), 'Connection Failure (code 405 : version du client refusée par WhatsApp (trop ancienne))');
    assert.equal(failureText('Connection Failure', 999), 'Connection Failure (code 999)');
    assert.equal(failureText('Connection Failure'), 'Connection Failure');
  });
});
