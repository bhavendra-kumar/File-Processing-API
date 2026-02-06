// Tests for secure upload + processing

process.env.MAX_UPLOAD_BYTES = '1024'; // 1KB for fast tests

const request = require('supertest');
const app = require('../server');

describe('POST /api/upload', () => {
  test('valid .txt file is accepted and processed', async () => {
    const res = await request(app)
      .post('/api/upload')
      .attach('file', Buffer.from('hello\nworld\n'), { filename: 'test.txt', contentType: 'text/plain' });

    expect(res.status).toBe(201);
    expect(res.body).toHaveProperty('file');
    expect(res.body.file).toMatchObject({
      originalName: 'test.txt',
      status: 'processed'
    });
    expect(res.body.file.processingResult).toMatchObject({
      type: 'txt',
      lines: 3
    });
  });

  test('invalid file type is rejected', async () => {
    const res = await request(app)
      .post('/api/upload')
      .attach('file', Buffer.from('MZ...'), { filename: 'malicious.exe', contentType: 'application/octet-stream' });

    expect(res.status).toBe(415);
    expect(res.body).toHaveProperty('code');
  });

  test('empty .txt file is rejected', async () => {
    const res = await request(app)
      .post('/api/upload')
      .attach('file', Buffer.from(''), { filename: 'empty.txt', contentType: 'text/plain' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('EMPTY_FILE');
  });

  test('large file is rejected with 413', async () => {
    const big = Buffer.alloc(2048, 'a'); // 2KB
    const res = await request(app)
      .post('/api/upload')
      .attach('file', big, { filename: 'big.txt', contentType: 'text/plain' });

    expect(res.status).toBe(413);
    expect(res.body.code).toBe('FILE_TOO_LARGE');
  });

  test('valid .csv file is accepted and processed', async () => {
    const csv = 'id,name\n1,Alice\n2,Bob\n';
    const res = await request(app)
      .post('/api/upload')
      .attach('file', Buffer.from(csv), { filename: 'data.csv', contentType: 'text/csv' });

    expect(res.status).toBe(201);
    expect(res.body.file.processingResult).toMatchObject({
      type: 'csv',
      rows: 2
    });
    expect(Array.isArray(res.body.file.processingResult.headers)).toBe(true);
  });
});
