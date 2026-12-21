// The Storage access cases, shared by the Firebase emulator test
// (storage.test.mjs) and the Postgres one (tests/postgres/storage.test.mjs).
// [who, op, path, metadata, expected, note]; op: get | put | putBig | delete
export const IMG = { contentType: 'image/jpeg' };
export const PDF = { contentType: 'application/pdf' };
export const EXE = { contentType: 'application/x-msdownload' };

// Files that exist before the cases run.
export const SEEDED = ['serviceJobs/j1/diagnosis/a.jpg', 'centerRequests/cr1/attachments/a.jpg', 'serviceCenterProfiles/sc1/documents/gst.pdf',
  'centerTechnicians/ct1/documents/id.pdf', 'claims/t1/bill.jpg', 'products/p1/photo.jpg', 'random/secret.txt'];

export const STORAGE_CASES = [
  ['t1', 'put', 'serviceJobs/j1/diagnosis/b.jpg', IMG, 'allow', 'own job photo'],
  ['t2', 'put', 'serviceJobs/j1/diagnosis/b.jpg', IMG, 'deny', 'someone else\'s job'],
  ['t1', 'put', 'serviceJobs/j1/diagnosis/b.exe', EXE, 'deny', 'not an image'],
  ['t1', 'putBig', 'serviceJobs/j1/diagnosis/c.jpg', IMG, 'deny', 'over 10 MB'],
  ['t1', 'get', 'serviceJobs/j1/diagnosis/a.jpg', null, 'allow'], ['t2', 'get', 'serviceJobs/j1/diagnosis/a.jpg', null, 'deny'],
  ['anon', 'get', 'serviceJobs/j1/diagnosis/a.jpg', null, 'deny'], ['wh', 'get', 'serviceJobs/j1/diagnosis/a.jpg', null, 'allow'],
  ['t1', 'delete', 'serviceJobs/j1/diagnosis/a.jpg', null, 'deny', 'evidence cannot be deleted'],
  ['sc1', 'put', 'centerRequests/cr1/attachments/b.pdf', PDF, 'allow'], ['t1', 'get', 'centerRequests/cr1/attachments/a.jpg', null, 'allow'],
  ['sc2', 'get', 'centerRequests/cr1/attachments/a.jpg', null, 'deny'], ['sc2', 'put', 'centerRequests/cr1/attachments/x.jpg', IMG, 'deny'],
  ['d1', 'put', 'centerRequests/cr1/attachments/x.jpg', IMG, 'deny', 'dealer is not staff'],
  ['c1', 'put', 'centerRequests/cr1/attachments/x.jpg', IMG, 'deny', 'customer is not staff'],
  ['sc1', 'put', 'serviceCenterProfiles/sc1/documents/pan.pdf', PDF, 'allow'], ['sc2', 'get', 'serviceCenterProfiles/sc1/documents/gst.pdf', null, 'deny'],
  ['sc1', 'put', 'serviceCenterProfiles/sc1/documents/gst.pdf', PDF, 'deny', 'uploaded documents are write-once'],
  ['t1', 'put', 'centerTechnicians/ct1/documents/dl.pdf', PDF, 'allow', 'own roster record'], ['sc1', 'get', 'centerTechnicians/ct1/documents/id.pdf', null, 'allow'],
  ['t2', 'get', 'centerTechnicians/ct1/documents/id.pdf', null, 'deny'],
  ['t1', 'put', 'claims/t1/bill2.jpg', IMG, 'allow'], ['t2', 'put', 'claims/t1/bill2.jpg', IMG, 'deny'], ['t2', 'get', 'claims/t1/bill.jpg', null, 'deny'],
  ['c1', 'put', 'claims/c1/bill.jpg', IMG, 'deny', 'customers do not file claims'],
  ['anon', 'get', 'products/p1/photo.jpg', null, 'allow', 'public'], ['t1', 'put', 'products/p1/x.jpg', IMG, 'deny'], ['wh', 'put', 'products/p1/x.jpg', IMG, 'allow'],
  ['sa', 'get', 'random/secret.txt', null, 'deny', 'deny by default'], ['sa', 'put', 'random/x.jpg', IMG, 'deny']
  ];
