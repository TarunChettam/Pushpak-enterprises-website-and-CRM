// What the Windows app keeps on the PC and what it may change offline.
// Agreed with the owner (design doc): offline for service center, technician
// and warehouse work on jobs; stock, money, approvals and accounts online only.

// Copied to the PC (only the documents the user may read; the server's
// read rules decide). 'statusLog' = every job's status history.
export const SYNCED = [
  'serviceJobs', 'centerRequests', 'publicServiceRequests', 'statusLog', 'centerTechnicians',
  'serviceCenterProfiles', 'users', 'notifications', 'technicianAvailability', 'technicianTimeline',
  'serviceCenterTimeline', 'serviceFeedback', 'productRegistrations', 'closeCodes', 'brands', 'products',
  'productModels', 'productCategories', 'productAttributes', 'priceLists', 'serviceChargeRates',
  'warrantyPlans', 'spareParts', 'spareRequests', 'pincodes', 'publicLocations', 'messageTemplates',
  'siteContent', 'settings', 'slaRules', 'inventory', 'productStock'
];

// May be changed with no internet: the change is saved on the PC and uploads
// when the internet is back. Everything else needs the internet.
export const OFFLINE_WRITES = [
  'serviceJobs', 'centerRequests', 'statusLog', 'notifications', 'technicianAvailability',
  'technicianTimeline', 'serviceCenterTimeline', 'serviceFeedback'
];

// 'serviceJobs/abc/statusLog' -> 'statusLog'
export const baseCollection = (c) => (/\/statusLog$/.test(c) ? 'statusLog' : c);
export const isSynced = (c) => SYNCED.includes(baseCollection(c));
export const offlineWritable = (c) => OFFLINE_WRITES.includes(baseCollection(c));
