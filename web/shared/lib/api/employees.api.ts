/**
 * @file shared/lib/api/employees.api.ts
 * Employees-related API endpoints.
 */
import client from "./client";
import { ApiResponseType } from "@/shared/types/api";
import { EmployeesDataType, EmployeeType } from "@/shared/types/employee";

async function unwrapResponse<T>(request: Promise<{ data: ApiResponseType<T> }>) {
  try {
    const response = await request;
    if (!response.data?.success || response.data.data === undefined) {
      throw new Error(response.data?.message || "Invalid API response.");
    }
    return response.data.data;
  } catch (error: unknown) {
    const err = error as { response?: { data?: { message?: unknown } } };
    const msg = err?.response?.data?.message;
    if (msg) {
      if (typeof msg === 'string') throw new Error(msg);
      else if (typeof msg === 'object' && msg !== null) {
        throw new Error((msg as { message?: string }).message || JSON.stringify(msg));
      }
    }
    throw error;
  }
}

export interface EmployeeInvitationType {
  id: string;
  name?: string | null;
  email: string;
  roleId: string;
  roleName?: string;
  departmentId?: string | null;
  departmentName?: string | null;
  designation?: string | null;
  dataScope: "OWN" | "TEAM" | "SUBORDINATES" | "BRANCH" | "ORGANIZATION" | "SHARED";
  status: "PENDING" | "ACCEPTED" | "REVOKED" | "EXPIRED";
  expiresAt: string;
  acceptedAt?: string | null;
  revokedAt?: string | null;
  createdAt: string;
  inviteUrl?: string;
}

export function fetchEmployees() {
  return unwrapResponse<EmployeesDataType>(client.get("/crm/employees"));
}

export function fetchEmployeeInvitations() {
  return unwrapResponse<{ invitations: EmployeeInvitationType[] }>(
    client.get("/crm/employees/invitations")
  );
}

export function revokeEmployeeInvitation(id: string) {
  return unwrapResponse<EmployeeInvitationType>(
    client.post(`/crm/employees/invitations/${id}/revoke`)
  );
}

export function resendEmployeeInvitation(id: string) {
  return unwrapResponse<EmployeeInvitationType & { inviteUrl: string }>(
    client.post(`/crm/employees/invitations/${id}/resend`)
  );
}

export function releaseEmployeeMembership(id: string) {
  return unwrapResponse<{ id: string; released: boolean }>(
    client.post(`/crm/employees/${id}/release`)
  );
}

export function createEmployee(data: Partial<EmployeeType> & {
  departmentId?: string;
  designation?: string;
  dataScope?: string;
}) {
  return unwrapResponse<EmployeeType & { inviteUrl?: string; inviteToken?: string }>(
    client.post("/crm/employees", data)
  );
}

export function updateEmployee(id: string, data: Partial<EmployeeType>) {
  return unwrapResponse<EmployeeType>(client.put(`/crm/employees/${id}`, data));
}

export function toggleEmployeeStatus(id: string, status: "ACTIVE" | "INACTIVE") {
  return unwrapResponse<EmployeeType>(client.patch(`/crm/employees/${id}`, { status }));
}

export function deleteEmployee(id: string) {
  return unwrapResponse<{ id: string }>(client.delete(`/crm/employees/${id}`));
}

