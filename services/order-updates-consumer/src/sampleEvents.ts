/**
 * Sample service_now_status_updates events, taken from the examples in the "Order Status Updates"
 * design document, plus a duplicate delivery and two unreadable events for the demo.
 */
const line = (type: string, so: string, soStage: string, ordl: string, stage: string, spec = 'Giganet Full Fibre Bundle v14') =>
  ({ DOMAIN_ORDER_UPDATE: { DOMAIN_ORDER_TYPE: type, DOMAIN_ORDER_REFERENCE: so, DOMAIN_ORDER_LINE_STAGE: soStage },
     ORDER_LINE_REFERENCE: ordl, ORDER_LINE_STAGE: stage, PRODUCT_SPECIFICATION: spec });

const ev = (key: string, partner: string, order: string, comment: string, state: string, ts: string, orderLine: object) => ({
  key,
  value: JSON.stringify({
    KEY: `"${key}"`, PARTNER_ID: partner, GIGANET_ORDER_REFERENCE: order, PARTNER_ORDER_REFERENCE: '[object Object]',
    COMMENT: comment, STATE: state, STATUS_TIMESTAMP: ts, ORDER_LINE_UPDATE: orderLine,
  }),
});

const P1 = '7806000005iLi4XYZ', P2 = '0016700026iKUp1DAAS';

export const SAMPLE_EVENTS: { key: string; value: string }[] = [
  ev('ORD00012885_1', P1, 'ORD00012885',
    "04-May-23 12:01:14 - Owen Idehen (Additional comments) ORDL00014784 - Giganet Full Fibre Bundle v14 - Comment was added &apos;Installation date has passed, please amend installation date.&apos;",
    'In progress', '2023-05-04 11:01:14',
    line('Service Order for FTTP Installation Service', 'SO00018612', 'Appointment confirmed', 'ORDL00014784', 'Confirmed KCI-2')),
  ev('ORD00013124_4', P2, 'ORD00013124',
    "09-May-23 11:56:16 - System (Additional comments) ORDL00015307 - Giganet Full Fibre Bundle v14 - Stage has changed to &apos;Web order&apos;",
    'Acknowledged', '2023-05-09 10:56:32', line('', '', '', 'ORDL00015307', 'Web order')),
  ev('ORD00013124_5', P2, 'ORD00013124',
    "09-May-23 11:56:16 - System (Additional comments) ORDL00015307 - Giganet Full Fibre Bundle v14 - Stage has changed to &apos;Web order&apos;",
    'In progress', '2023-05-09 10:56:33', line('', '', '', 'ORDL00015307', 'Web order')),
  // the same event delivered twice (e.g. the producer retried): must not create a second row
  ev('ORD00013124_5', P2, 'ORD00013124',
    "09-May-23 11:56:16 - System (Additional comments) ORDL00015307 - Giganet Full Fibre Bundle v14 - Stage has changed to &apos;Web order&apos;",
    'In progress', '2023-05-09 10:56:33', line('', '', '', 'ORDL00015307', 'Web order')),
  ev('ORD00013124_6', P2, 'ORD00013124',
    "09-May-23 11:56:46 - System (Additional comments) SO00019432 - Service Order for Full Fibre Service - Stage has changed to &apos;Full Fibre Service CI created&apos;",
    'In progress', '2023-05-09 10:56:46',
    line('Service Order for FTTP Installation Service', 'SO00019431', '', 'ORDL00015307', 'Web order')),
  ev('ORD00013125_1', P2, 'ORD00013125',
    '09-May-23 11:57:43 - Order Portal (Additional comments) This is a TMF product order illustration from Order Portal',
    'Draft', '2023-05-09 10:57:43', line('', '', '', '', '', '')),
  ev('ORD00013125_2', P2, 'ORD00013125',
    '09-May-23 11:57:43 - Order Portal (Additional comments) This is a TMF product order illustration from Order Portal',
    'New', '2023-05-09 10:57:44', line('', '', '', 'ORDL00015308', '')),
  // an unreadable event: not JSON at all
  { key: 'ORD00013125_x', value: '<html>502 Bad Gateway</html>' },
  ev('ORD00013125_3', P2, 'ORD00013125',
    "09-May-23 11:57:45 - System (Additional comments) ORDL00015308 - Giganet Full Fibre Bundle v14 - Stage has changed to &apos;Web order&apos;",
    'New', '2023-05-09 10:57:45', line('', '', '', 'ORDL00015308', '')),
  ev('ORD00013125_4', P2, 'ORD00013125',
    "09-May-23 11:57:46 - System (Additional comments) ORDL00015308 - Giganet Full Fibre Bundle v14 - Stage has changed to &apos;Web order&apos;",
    'Acknowledged', '2023-05-09 10:58:03', line('', '', '', 'ORDL00015308', 'Web order')),
  // an unreadable event: valid JSON but no order reference
  { key: 'ORD-missing', value: JSON.stringify({ KEY: 'ORD-missing', PARTNER_ID: P2, STATE: 'New', STATUS_TIMESTAMP: '2023-05-09 10:58:10' }) },
  ev('ORD00013125_6', P2, 'ORD00013125',
    "09-May-23 11:58:18 - System (Additional comments) SO00019437 - Service Order for Full Fibre Service - Stage has changed to &apos;Full Fibre Service CI created&apos;",
    'In progress', '2023-05-09 10:58:18',
    line('Service Order for FTTP Installation Service', 'SO00019436', '', 'ORDL00015308', 'Web order')),
];
