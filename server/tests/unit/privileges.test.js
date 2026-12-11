import { describe, it } from 'mocha';
import { expect } from 'chai';

import privileges from '../../helpers/privileges.js';

/**
 * isAdmin gates every write: requireAdmin runs it on the token claims and
 * again on the account read from chronas-users. Token claims can carry the
 * privilege as a string, so the check must compare numbers.
 */
describe('## privileges.isAdmin', () => {
  const { isAdmin } = privileges;

  it('accepts privilege 5 and above', () => {
    expect(isAdmin({ privilege: 5 })).to.equal(true);
    expect(isAdmin({ privilege: 6 })).to.equal(true);
  });

  it('refuses privilege 4 and below', () => {
    [4, 1, 0, -1].forEach((privilege) => {
      expect(isAdmin({ privilege }), `privilege ${privilege}`).to.equal(false);
    });
  });

  it('reads a privilege sent as a string as a number', () => {
    expect(isAdmin({ privilege: '5' })).to.equal(true);
    expect(isAdmin({ privilege: '4' })).to.equal(false);
  });

  it('refuses a missing, empty or non-numeric privilege', () => {
    [{}, { privilege: null }, { privilege: undefined }, { privilege: '' }, { privilege: 'admin' }, { privilege: NaN }]
      .forEach((auth) => {
        expect(isAdmin(auth), JSON.stringify(auth)).to.equal(false);
      });
  });

  it('refuses a missing auth object', () => {
    expect(isAdmin(undefined)).to.equal(false);
    expect(isAdmin(null)).to.equal(false);
  });

  it('does not let a Patreon subscription make a non-admin an admin', () => {
    expect(isAdmin({ privilege: 1, subscription: 'patreon' })).to.equal(false);
    expect(isAdmin({ privilege: 4, subscription: '1' })).to.equal(false);
  });

  it('always answers a boolean', () => {
    expect(isAdmin({ privilege: 5 })).to.be.a('boolean');
    expect(isAdmin(null)).to.be.a('boolean');
  });
});
