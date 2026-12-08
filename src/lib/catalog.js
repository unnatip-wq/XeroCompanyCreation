// Fictional names only.
export const CUSTOMER_NAMES = [
  'Alder & Finch Consulting', 'Bluewater Logistics', 'Copperline Retail', 'Driftwood Hospitality',
  'Evergreen Health Partners', 'Foxglove Media', 'Granite Peak Engineering', 'Harbourlight Studios',
  'Ironbark Construction', 'Juniper Learning', 'Kestrel Aviation Services', 'Lumen Analytics',
  'Meadowbrook Foods', 'Northwind Outfitters', 'Oakridge Property Group', 'Pinecrest Software',
  'Quartz Financial Advisory', 'Riverstone Pharma', 'Saltmarsh Marine', 'Tidewell Energy',
];
export const SUPPLIER_NAMES = [
  'Apex Office Supplies', 'Brightspark Electrical', 'Cloudnine Hosting', 'Delta Freight Forwarding',
  'Elm Street Facilities', 'Fairway Insurance Brokers', 'Greenleaf Cleaning Co', 'Hilltop IT Services',
  'Indigo Print & Design', 'Jetstream Travel', 'Keystone Legal LLP', 'Lighthouse Recruitment',
  'Maple Telecom', 'Nimbus Software Licences', 'Orchard Catering',
];
export const SALES_ITEMS = [
  'Consulting services', 'Implementation services', 'Monthly retainer', 'Software subscription',
  'Training workshop', 'Support package', 'Project milestone', 'Data migration', 'Advisory fee',
];
export const PURCHASE_ITEMS = [
  'Office supplies', 'Cloud hosting', 'Freight charges', 'Professional fees', 'Travel expenses',
  'Software licences', 'Facilities maintenance', 'Telephone & internet', 'Insurance premium', 'Catering',
];

export function nameList(base, count) {
  return Array.from({ length: count }, (_, i) =>
    i < base.length ? base[i] : `${base[i % base.length]} ${Math.floor(i / base.length) + 1}`);
}
