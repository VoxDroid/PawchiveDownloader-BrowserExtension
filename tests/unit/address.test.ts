/** The same addresses as in the desktop app's tests. */
import { describe, expect, it } from 'vitest';
import { isPublicHost } from '../../src/lib/net/address';

const HOME = [
  'http://127.0.0.1/secret.zip',
  'http://127.1/a.zip',
  'http://2130706433/a.zip',
  'http://0x7f000001/a.zip',
  'http://0x7f.0.0.1/a.zip',
  'http://0177.0.0.1/a.zip',
  'http://017700000001/a.zip',
  'http://0/a.zip',
  'http://0.0.0.0/a.zip',
  'http://0.1.2.3/a.zip',
  'http://10.0.0.5/a.zip',
  'http://172.16.0.1/a.zip',
  'http://172.31.255.255/a.zip',
  'http://192.168.1.1/a.zip',
  'http://169.254.169.254/latest.txt',
  'http://100.64.0.1/a.zip',
  'http://100.127.255.254/a.zip',
  'http://192.0.0.8/a.zip',
  'http://198.18.0.1/a.zip',
  'http://224.0.0.1/a.zip',
  'http://255.255.255.255/a.zip',
  'http://[::1]/a.zip',
  'http://[::]/a.zip',
  'http://[0:0:0:0:0:0:0:1]/a.zip',
  'http://[::ffff:127.0.0.1]/a.zip',
  'http://[::ffff:7f00:1]/a.zip',
  'http://[::ffff:192.168.0.1]/a.zip',
  'http://[::127.0.0.1]/a.zip',
  'http://[64:ff9b::7f00:1]/a.zip',
  'http://[64:ff9b::a9fe:a9fe]/a.zip',
  'http://[2002:7f00:1::]/a.zip',
  'http://[2002:c0a8:101::1]/a.zip',
  'http://[2001:0:4136:e378:8000:63bf:80ff:fffe]/a.zip',
  'http://[fc00::1]/a.zip',
  'http://[fd12:3456::1]/a.zip',
  'http://[fe80::1]/a.zip',
  'http://[fec0::1]/a.zip',
  'http://[ff02::1]/a.zip',
  'http://[2001:db8::1]/a.zip',
  'http://[64:ff9b:1::808:808]/a.zip',
  'http://192.0.2.1/a.zip',
  'http://198.51.100.1/a.zip',
  'http://203.0.113.1/a.zip',
  'http://localhost/secret.zip',
  'http://LOCALHOST./a.zip',
  'http://localhost:8080/a.zip',
  'http://a.b.localhost/a.zip',
  'http://router/a.zip',
  'http://router./a.zip',
  'http://nas.local/a.zip',
  'http://db.internal/a.zip',
  'http://box.lan/a.zip',
  'http://printer.home.arpa/a.zip',
  'http://user:pw@127.0.0.1/a.zip',
  'http://example.com@127.0.0.1/a.zip',
  'http://%31%32%37.0.0.1/a.zip',
  'http://１２７.0.0.1/a.zip',
];

const PUBLIC = [
  'https://example.com/pack.zip',
  'https://files.catbox.moe/abc.png',
  'http://93.184.216.34/a.zip',
  'http://8.8.8.8/a.zip',
  'http://100.63.255.255/a.zip',
  'http://100.128.0.1/a.zip',
  'http://172.15.0.1/a.zip',
  'http://172.32.0.1/a.zip',
  'http://192.0.3.1/a.zip',
  'http://198.51.101.1/a.zip',
  'http://203.0.114.1/a.zip',
  'http://[2606:4700::1111]/a.zip',
  'http://[::ffff:8.8.8.8]/a.zip',
  'http://[64:ff9b::808:808]/a.zip',
  'http://[2002:808:808::1]/a.zip',
  'https://example.com./a.zip',
  'https://example.com/a.zip',
  'https://xn--bcher-kva.example/a.zip',
  'http://[64:ff9b:2::1]/a.zip',
];

describe('isPublicHost', () => {
  it('knows this computer and the home network, however they are written', () => {
    expect(HOME.filter((link) => isPublicHost(new URL(link)))).toEqual([]);
  });

  it('takes the rest for the internet', () => {
    expect(PUBLIC.filter((link) => !isPublicHost(new URL(link)))).toEqual([]);
  });
});
