"use client";

import { useState, useCallback } from "react";
import dynamic from "next/dynamic";
import {
  Users,
  UserPlus,
  Download,
  Trash2,
  RotateCcw,
  Mail,
  Ban,
  Send,
  Copy,
} from "lucide-react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  fetchEmployeeInvitations,
  resendEmployeeInvitation,
  revokeEmployeeInvitation,
  type EmployeeInvitationType,
} from "@/shared/lib/api/employees.api";
import { Button } from "@/shared/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/shared/ui/select";
import {
  CRMPageContainer,
  CRMPageHeader,
  CRMTableCard,
  CRMToolbar,
  CRMPagination,
  PageErrorState,
  FormModal,
  CRMDeleteDialog,
} from "@/shared/components/crm";
import { toast } from "sonner";
import { useDeleteEmployee } from "@/shared/hooks/use-hrm";
import { EmployeeType } from "@/shared/types/employee";
import {
  useEmployeesData,
  getSafeEmployeeStr,
} from "@/features/employees/hooks/use-employees-data";
import { useEmployeesUrlState } from "@/features/employees/hooks/use-employees-url-state";
import { EmployeesDataTable } from "@/features/employees/components/EmployeesDataTable";

const EmployeeForm = dynamic(
  () => import("@/features/forms/EmployeeForm").then((mod) => mod.EmployeeForm)
);

const EmployeeDetailsDialog = dynamic(
  () => import("@/features/employees/components/EmployeeDetailsDialog").then((mod) => mod.EmployeeDetailsDialog),
  { ssr: false }
);

export default function EmployeesPage() {
  // Modals & Dialogs State
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [isViewModalOpen, setIsViewModalOpen] = useState(false);
  const [selectedEmployee, setSelectedEmployee] = useState<EmployeeType | null>(null);

  // Deletion State
  const [employeeToDelete, setEmployeeToDelete] = useState<EmployeeType | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [bulkDeleteModalOpen, setBulkDeleteModalOpen] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);

  const deleteMutation = useDeleteEmployee();
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<"all" | "active" | "suspended" | "invitations">("all");

  const { data: invitationsData, isLoading: invitationsLoading } = useQuery({
    queryKey: ["employee-invitations"],
    queryFn: fetchEmployeeInvitations,
  });

  const revokeMutation = useMutation({
    mutationFn: revokeEmployeeInvitation,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["employee-invitations"] });
      toast.success("Invitation revoked");
    },
    onError: (err: Error) => toast.error(err.message || "Failed to revoke invitation"),
  });

  const resendMutation = useMutation({
    mutationFn: resendEmployeeInvitation,
    onSuccess: async (data) => {
      queryClient.invalidateQueries({ queryKey: ["employee-invitations"] });
      if (data?.inviteUrl && navigator?.clipboard) {
        await navigator.clipboard.writeText(data.inviteUrl).catch(() => {});
        toast.success("Invitation resent & new link copied to clipboard");
      } else {
        toast.success("Invitation resent");
      }
    },
    onError: (err: Error) => toast.error(err.message || "Failed to resend invitation"),
  });

  const invitationsList: EmployeeInvitationType[] = invitationsData?.invitations || [];
  const pendingInvitesCount = invitationsList.filter((i) => i.status === "PENDING").length;

  // URL state (?new=true auto open handler)
  useEmployeesUrlState({
    onOpenAddModal: () => {
      setSelectedEmployee(null);
      setIsAddModalOpen(true);
    },
  });

  // Data & List Orchestration Hook
  const {
    paginatedEmployees,
    isLoading,
    isError,
    error,
    refetch,
    search,
    setSearch,
    roleFilter,
    setRoleFilter,
    uniqueRoles,
    statusFilter,
    setStatusFilter,
    hasActiveFilters,
    handleClearFilters,
    sortConfig,
    setSort,
    currentPage,
    setCurrentPage,
    rowsPerPage,
    setRowsPerPage,
    totalPages,
    totalEmployees,
    selectedEmployeeIds,
    setSelectedEmployeeIds,
    toggleSelectAllCurrentPage,
    toggleSelectEmployee,
    exportCSV,
    handleToggleStatus,
  } = useEmployeesData();

  // Handlers for Row Actions
  const handleViewEmployee = useCallback((emp: EmployeeType) => {
    setSelectedEmployee(emp);
    setIsViewModalOpen(true);
  }, []);

  const handleEditEmployee = useCallback((emp: EmployeeType) => {
    setSelectedEmployee(emp);
    setIsEditModalOpen(true);
  }, []);

  const handleDeletePrompt = useCallback((emp: EmployeeType) => {
    setEmployeeToDelete(emp);
  }, []);

  // Single Delete Confirmation
  const handleDeleteSingle = async () => {
    if (!employeeToDelete) return;
    try {
      setDeleting(true);
      await deleteMutation.mutateAsync(employeeToDelete.id);
      toast.success("Employee deleted successfully");
      setSelectedEmployeeIds((prev) => prev.filter((id) => id !== employeeToDelete.id));
      setEmployeeToDelete(null);
      refetch();
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : "Failed to delete employee";
      toast.error(errorMsg);
    } finally {
      setDeleting(false);
    }
  };

  // Bulk Delete Confirmation
  const handleBulkDelete = async () => {
    if (selectedEmployeeIds.length === 0) return;
    try {
      setBulkDeleting(true);
      for (const id of selectedEmployeeIds) {
        await deleteMutation.mutateAsync(id);
      }
      toast.success(`${selectedEmployeeIds.length} employee(s) deleted successfully`);
      setSelectedEmployeeIds([]);
      setBulkDeleteModalOpen(false);
      refetch();
    } catch {
      toast.error("An error occurred during bulk deletion");
    } finally {
      setBulkDeleting(false);
    }
  };

  return (
    <CRMPageContainer twoStageScroll>
      {/* 1. Standard Page Header */}
      <CRMPageHeader
        title="Employees"
        description="Invite team members with Google sign-in, manage roles and permissions, and review invitations."
        icon={Users}
        primaryAction={{
          label: "Invite Employee",
          icon: UserPlus,
          onClick: () => {
            setSelectedEmployee(null);
            setIsAddModalOpen(true);
          },
        }}
      />

      {/* Quick View Tabs */}
      <div className="flex flex-wrap items-center gap-2">
        {(
          [
            { id: "all", label: "All Employees" },
            { id: "active", label: "Active Employees" },
            { id: "suspended", label: "Suspended Employees" },
            { id: "invitations", label: `Pending Invitations (${pendingInvitesCount})` },
          ] as const
        ).map((tab) => (
          <Button
            key={tab.id}
            type="button"
            variant={activeTab === tab.id ? "default" : "outline"}
            size="sm"
            onClick={() => {
              setActiveTab(tab.id);
              if (tab.id === "all") setStatusFilter("ALL");
              if (tab.id === "active") setStatusFilter("ACTIVE");
              if (tab.id === "suspended") setStatusFilter("SUSPENDED");
            }}
            className="h-8 text-xs font-semibold rounded-lg"
          >
            {tab.label}
          </Button>
        ))}
      </div>

      {/* 2. Main Data Card Container */}
      <CRMTableCard>
        {activeTab === "invitations" ? (
          <div className="p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">
                Employee Invitations ({invitationsList.length})
              </h3>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  setSelectedEmployee(null);
                  setIsAddModalOpen(true);
                }}
                className="h-8 text-xs gap-1.5"
              >
                <UserPlus className="w-3.5 h-3.5" />
                Invite Employee
              </Button>
            </div>

            {invitationsLoading ? (
              <p className="text-xs text-muted-foreground py-8 text-center">
                Loading invitations…
              </p>
            ) : invitationsList.length === 0 ? (
              <p className="text-xs text-muted-foreground py-8 text-center">
                No employee invitations yet. Click &ldquo;Invite Employee&rdquo; to send a Google sign-in invite.
              </p>
            ) : (
              <div className="overflow-x-auto border border-border rounded-xl">
                <table className="w-full text-xs text-left">
                  <thead className="bg-muted/40 text-muted-foreground uppercase text-[11px]">
                    <tr>
                      <th className="px-4 py-3 font-semibold">Employee</th>
                      <th className="px-4 py-3 font-semibold">Role &amp; Designation</th>
                      <th className="px-4 py-3 font-semibold">Scope</th>
                      <th className="px-4 py-3 font-semibold">Status</th>
                      <th className="px-4 py-3 font-semibold text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {invitationsList.map((inv) => (
                      <tr key={inv.id} className="hover:bg-muted/20">
                        <td className="px-4 py-3">
                          <div className="font-medium text-foreground">{inv.name || "—"}</div>
                          <div className="text-muted-foreground flex items-center gap-1">
                            <Mail className="w-3 h-3" />
                            {inv.email}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <div className="font-medium text-foreground">{inv.roleName || "—"}</div>
                          {inv.designation && (
                            <div className="text-muted-foreground">{inv.designation}</div>
                          )}
                        </td>
                        <td className="px-4 py-3 font-mono text-[11px]">{inv.dataScope}</td>
                        <td className="px-4 py-3">
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                              inv.status === "PENDING"
                                ? "bg-amber-500/10 text-amber-600"
                                : inv.status === "ACCEPTED"
                                  ? "bg-emerald-500/10 text-emerald-600"
                                  : "bg-muted text-muted-foreground"
                            }`}
                          >
                            {inv.status}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-right space-x-1.5">
                          {inv.status !== "ACCEPTED" && (
                            <>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={resendMutation.isPending}
                                onClick={() => resendMutation.mutate(inv.id)}
                                className="h-7 px-2 text-[11px] gap-1"
                              >
                                <Send className="w-3 h-3" />
                                Resend
                              </Button>
                              {inv.status === "PENDING" && (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  disabled={revokeMutation.isPending}
                                  onClick={() => revokeMutation.mutate(inv.id)}
                                  className="h-7 px-2 text-[11px] gap-1 text-destructive hover:text-destructive"
                                >
                                  <Ban className="w-3 h-3" />
                                  Revoke
                                </Button>
                              )}
                            </>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ) : (
        <>
        {/* Canonical Toolbar */}
        <CRMToolbar
          searchQuery={search}
          setSearchQuery={setSearch}
          placeholder="Search employees by name, email..."
          selectedCount={selectedEmployeeIds.length}
          bulkActions={
            <Button
              variant="destructive"
              size="sm"
              onClick={() => setBulkDeleteModalOpen(true)}
              className="h-7 text-xs font-semibold px-2.5 gap-1.5 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5 shrink-0" />
              <span>Delete Selected</span>
            </Button>
          }
          filters={
            <div className="flex items-center gap-2">
              {/* Status Filter */}
              <Select value={statusFilter} onValueChange={setStatusFilter}>
                <SelectTrigger
                  aria-label="Filter by status"
                  className="h-9 w-[130px] text-xs font-semibold bg-background"
                >
                  <SelectValue placeholder="All Status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ALL">All Status</SelectItem>
                  <SelectItem value="ACTIVE">Active</SelectItem>
                  <SelectItem value="INACTIVE">Inactive</SelectItem>
                  <SelectItem value="SUSPENDED">Suspended</SelectItem>
                </SelectContent>
              </Select>

              {/* Role Filter */}
              <Select value={roleFilter} onValueChange={setRoleFilter}>
                <SelectTrigger
                  aria-label="Filter by role"
                  className="h-9 w-[140px] text-xs font-semibold bg-background"
                >
                  <SelectValue placeholder="All Roles" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ALL">All Roles</SelectItem>
                  {uniqueRoles.map((role) => (
                    <SelectItem key={role} value={role}>
                      {role}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          }
          actions={
            <div className="flex items-center gap-2">
              {hasActiveFilters && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleClearFilters}
                  className="h-9 gap-1.5 text-xs font-semibold cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5 text-muted-foreground" />
                  <span>Reset Filters</span>
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={exportCSV}
                className="h-9 gap-1.5 text-xs font-semibold cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-muted-foreground" />
                <span>Export</span>
              </Button>
            </div>
          }
        />

        {/* 3. Table / Feedback States */}
        {isError ? (
          <PageErrorState
            title="Failed to load employees"
            message={
              error instanceof Error
                ? error.message
                : "Unable to retrieve employee records. Please check your connection and retry."
            }
            onRetry={refetch}
            className="flex-1"
          />
        ) : (
          <div className="overflow-x-auto min-h-0 relative flex flex-col">
            <EmployeesDataTable
              employees={paginatedEmployees}
              selectedEmployeeIds={selectedEmployeeIds}
              onToggleSelectAll={toggleSelectAllCurrentPage}
              onToggleSelect={toggleSelectEmployee}
              sortConfig={sortConfig}
              onSort={setSort}
              isLoading={isLoading}
              onViewEmployee={handleViewEmployee}
              onEditEmployee={handleEditEmployee}
              onToggleStatus={handleToggleStatus}
              onDeleteEmployee={handleDeletePrompt}
              onClearFilters={handleClearFilters}
              hasActiveFilters={hasActiveFilters}
              onAddEmployee={() => {
                setSelectedEmployee(null);
                setIsAddModalOpen(true);
              }}
            />
          </div>
        )}

        {/* 4. Canonical Pagination */}
        <CRMPagination
          currentPage={currentPage}
          totalPages={totalPages}
          totalItems={totalEmployees}
          rowsPerPage={rowsPerPage}
          onPageChange={setCurrentPage}
          onRowsPerPageChange={setRowsPerPage}
          itemName="Employees"
          pageSizeOptions={[10, 25, 50, 100]}
        />
        </>
        )}
      </CRMTableCard>

      {/* 5. Invite Employee Modal */}
      <FormModal
        title="Invite Employee"
        description="Send a secure single-use Google sign-in invitation to join your company."
        isOpen={isAddModalOpen}
        onOpenChange={(open) => {
          setIsAddModalOpen(open);
          if (!open) setSelectedEmployee(null);
        }}
        size="md"
      >
        <EmployeeForm
          onSuccess={() => {
            setIsAddModalOpen(false);
            setSelectedEmployee(null);
            refetch();
          }}
          onCancel={() => {
            setIsAddModalOpen(false);
            setSelectedEmployee(null);
          }}
        />
      </FormModal>

      {/* 6. Edit Employee Modal */}
      <FormModal
        title="Edit Employee"
        description="Update role, email, status, and permissions for this staff member."
        isOpen={isEditModalOpen}
        onOpenChange={(open) => {
          setIsEditModalOpen(open);
          if (!open) setSelectedEmployee(null);
        }}
        size="md"
      >
        <EmployeeForm
          initialData={
            selectedEmployee
              ? {
                  id: selectedEmployee.id,
                  name: selectedEmployee.name,
                  email: selectedEmployee.email,
                  role: selectedEmployee.role,
                  status: (["ACTIVE", "INACTIVE", "SUSPENDED"].includes(selectedEmployee.status)
                    ? selectedEmployee.status
                    : "ACTIVE") as "ACTIVE" | "INACTIVE" | "SUSPENDED",
                }
              : undefined
          }
          onSuccess={() => {
            setIsEditModalOpen(false);
            setSelectedEmployee(null);
            refetch();
          }}
          onCancel={() => {
            setIsEditModalOpen(false);
            setSelectedEmployee(null);
          }}
        />
      </FormModal>

      {/* 7. View Employee Details Dialog */}
      <EmployeeDetailsDialog
        employee={selectedEmployee}
        isOpen={isViewModalOpen}
        onOpenChange={(open) => {
          setIsViewModalOpen(open);
          if (!open && !isEditModalOpen) setSelectedEmployee(null);
        }}
      />

      {/* 8. Single Delete Confirmation Dialog */}
      <CRMDeleteDialog
        mode="single"
        isOpen={Boolean(employeeToDelete)}
        onOpenChange={(open) => !open && setEmployeeToDelete(null)}
        title="Delete Employee?"
        itemName="Employee"
        description={
          <>
            Are you sure you want to remove{" "}
            <strong className="text-foreground">
              {employeeToDelete ? getSafeEmployeeStr(employeeToDelete.name) : ""}
            </strong>
            ? This action cannot be undone.
          </>
        }
        confirmLabel="Delete Employee"
        onConfirm={handleDeleteSingle}
        isDeleting={deleting}
      />

      {/* 9. Bulk Delete Confirmation Dialog */}
      <CRMDeleteDialog
        mode="bulk"
        isOpen={bulkDeleteModalOpen}
        onOpenChange={setBulkDeleteModalOpen}
        title={`Delete ${selectedEmployeeIds.length} Selected Employees?`}
        itemName="Employee"
        selectedCount={selectedEmployeeIds.length}
        description="This will permanently delete all selected staff profiles. This action cannot be undone."
        confirmLabel="Delete Selected"
        onConfirm={handleBulkDelete}
        isDeleting={bulkDeleting}
      />
    </CRMPageContainer>
  );
}
