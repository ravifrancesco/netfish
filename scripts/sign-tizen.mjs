// Signs the Samsung TV app: node scripts/sign-tizen.mjs <folder with the app's files> <folder with the keys>
// adds author-signature.xml and signature1.xml (W3C widget signatures, as Tizen Studio writes them).
// A 2020 TV is happy with Tizen's own public developer certificates; TVs from 2023 want one made for
// that very TV, so TizenBrew or Tizen Studio signs it again on the way in.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const [app, keys] = process.argv.slice(2);
const NS = 'http://www.w3.org/2000/09/xmldsig#';
const lines = (base64) => base64.replace(/(.{76})(?=.)/g, '$1\n');
const digest = (data) => crypto.createHash('sha512').update(data).digest('base64');
const read = (name) => fs.readFileSync(path.join(keys, name), 'utf8');
const certificate = (name) => read(name).replace(/-----[^-]+-----|\s/g, '');

/** Written the way it's canonicalised (no stray spaces, every tag closed), so it's hashed as it is. */
function signature(id, role, files, key, certificates) {
  const property = (name, inside) => `<SignatureProperty Id="${name}" Target="#${id}">${inside}</SignatureProperty>`;
  const object =
    '<Object Id="prop"><SignatureProperties xmlns:dsp="http://www.w3.org/2009/xmldsig-properties">' +
    property('profile', '<dsp:Profile URI="http://www.w3.org/ns/widgets-digsig#profile"></dsp:Profile>') +
    property('role', `<dsp:Role URI="http://www.w3.org/ns/widgets-digsig#role-${role}"></dsp:Role>`) +
    property('identifier', '<dsp:Identifier></dsp:Identifier>') +
    '</SignatureProperties></Object>';
  const reference = (uri, hash, transforms = '') =>
    `<Reference URI="${uri}">\n${transforms}<DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha512"></DigestMethod>\n<DigestValue>${lines(hash)}</DigestValue>\n</Reference>\n`;
  const signed =
    '<CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></CanonicalizationMethod>\n' +
    '<SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha512"></SignatureMethod>\n' +
    files.map(([name, data]) => reference(encodeURIComponent(name), digest(data))).join('') +
    reference(
      '#prop',
      digest(object.replace('<Object ', `<Object xmlns="${NS}" `)),
      '<Transforms>\n<Transform Algorithm="http://www.w3.org/2006/12/xml-c14n11"></Transform>\n</Transforms>\n',
    );
  const value = crypto.createSign('RSA-SHA512').update(`<SignedInfo xmlns="${NS}">\n${signed}</SignedInfo>`).sign(read(key), 'base64');
  const chain = certificates.map((name) => `<X509Certificate>\n${lines(certificate(name))}\n</X509Certificate>\n`).join('');
  return Buffer.from(
    `<Signature xmlns="${NS}" Id="${id}">\n<SignedInfo>\n${signed}</SignedInfo>\n<SignatureValue>\n${lines(value)}\n</SignatureValue>\n` +
      `<KeyInfo>\n<X509Data>\n${chain}</X509Data>\n</KeyInfo>\n${object}\n</Signature>\n`,
  );
}

const files = fs.readdirSync(app).filter((name) => !/signature.*\.xml$/.test(name)).sort().map((name) => [name, fs.readFileSync(path.join(app, name))]);
const author = signature('AuthorSignature', 'author', files, 'author.key', ['author.pem', 'author-ca.pem']);
fs.writeFileSync(path.join(app, 'author-signature.xml'), author);
fs.writeFileSync(
  path.join(app, 'signature1.xml'),
  signature('DistributorSignature', 'distributor', [['author-signature.xml', author], ...files], 'distributor.key', ['distributor.pem', 'distributor-ca.pem']),
);
