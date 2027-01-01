/** What a record is linked to, for matching legal holds. */
export type Subject = "customer" | "componentBooking" | "supportTicket";

interface Policy {
  /** Postgres interval, counted in calendar days or years. */
  period: string;
  action: "Delete" | "DeIdentify";
  /** The only kind of subject a hold on this class can name. Null while nothing deletes the class. */
  subject: Subject | null;
}

/** The retention schedule in docs/security/data-retention-and-legal-hold.md. */
export const policies = {
  BookingRelatedSupportTicket: { period: "7 years", action: "Delete", subject: "supportTicket" },
  GeneralSupportTicket: { period: "2 years", action: "Delete", subject: "supportTicket" },
  SupportAttachment: { period: "90 days", action: "Delete", subject: "supportTicket" },
  SecurityAuditRecord: { period: "2 years", action: "Delete", subject: "supportTicket" },
  WebhookPayloadBody: { period: "90 days", action: "Delete", subject: "componentBooking" },
  NotificationRenderedContent: { period: "90 days", action: "Delete", subject: "componentBooking" },
  AbandonedCheckoutState: { period: "30 days", action: "Delete", subject: "customer" },
  CanonicalBookingEvidence: { period: "7 years", action: "Delete", subject: null },
  SuccessfulSupplierPayload: { period: "90 days", action: "Delete", subject: null },
  ExceptionalSupplierPayload: { period: "1 year", action: "Delete", subject: null },
  TravellerSensitiveFieldMinimisation: { period: "90 days", action: "Delete", subject: null },
  PayoutRecipient: { period: "90 days", action: "DeIdentify", subject: "customer" },
  OrganiserMessages: { period: "30 days", action: "Delete", subject: "componentBooking" },
  ArrivalNotes: { period: "7 days", action: "Delete", subject: "componentBooking" },
  StayRequests: { period: "7 days", action: "Delete", subject: "componentBooking" },
  GuestNames: { period: "90 days", action: "Delete", subject: "componentBooking" },
  AddOnCodes: { period: "30 days", action: "Delete", subject: "componentBooking" },
  FlightRequests: { period: "7 days", action: "Delete", subject: "componentBooking" },
  MembershipNumbers: { period: "90 days", action: "Delete", subject: "componentBooking" },
  CustomerAccountClosure: { period: "90 days", action: "DeIdentify", subject: "customer" },
} as const satisfies Record<string, Policy>;

export type RecordClass = keyof typeof policies;
/** The classes something actually deletes. */
export type SweptClass = { [K in RecordClass]: (typeof policies)[K]["subject"] extends null ? never : K }[RecordClass];
export const policyVersion = 1;
export const subjectColumns: Record<Subject, string> = {
  customer: "customer_id", componentBooking: "component_booking_id", supportTicket: "support_ticket_id",
};
