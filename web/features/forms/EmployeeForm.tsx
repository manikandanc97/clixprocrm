"use client";

import React, { useEffect, useMemo, useState } from "react";
import { useForm, SubmitHandler } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import { Form } from "@/shared/ui/form";
import { FormInput, FormSelect } from "@/shared/components/form-fields";
import { Button } from "@/shared/ui/button";
import { FormSubmitButton } from "@/shared/components/form-submit-button";
import { AppIcon } from "@/shared/components/icons/icon-registry";
import { useDirtyForm } from "@/shared/hooks/use-dirty-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createEmployee, updateEmployee } from "@/shared/lib/api/employees.api";
import client from "@/shared/lib/api/client";
import { toast } from "sonner";
import { Building2, Check, Copy, Link2 } from "lucide-react";
import { useWorkspace } from "@/shared/hooks/use-settings";
import { useAuth } from "@/features/auth/components/auth-provider";

const employeeSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters"),
  email: z.string().email("Enter a valid Google email address"),
  role: z.string().min(1, "Role is required"),
  designation: z.string().optional(),
  departmentId: z.string().optional(),
  dataScope: z.enum(["OWN", "TEAM", "SUBORDINATES", "BRANCH", "ORGANIZATION"]),
  status: z.enum(["ACTIVE", "INACTIVE", "SUSPENDED"]).optional(),
});

type EmployeeFormValues = z.infer<typeof employeeSchema>;

interface EmployeeInitialData {
  id?: string;
  name?: string;
  email?: string;
  role?: string;
  designation?: string | null;
  departmentId?: string | null;
  dataScope?: "OWN" | "TEAM" | "SUBORDINATES" | "BRANCH" | "ORGANIZATION";
  status?: "ACTIVE" | "INACTIVE" | "SUSPENDED";
}

interface EmployeeFormProps {
  initialData?: EmployeeInitialData;
  onSuccess?: () => void;
  onCancel?: () => void;
}

const DATA_SCOPE_OPTIONS = [
  { label: "Own Records Only", value: "OWN" },
  { label: "Team Records", value: "TEAM" },
  { label: "Subordinates", value: "SUBORDINATES" },
  { label: "Branch Records", value: "BRANCH" },
  { label: "Organization-Wide", value: "ORGANIZATION" },
];

export const EmployeeForm = ({ initialData, onSuccess, onCancel }: EmployeeFormProps) => {
  const queryClient = useQueryClient();
  const isEditing = !!initialData;
  const [generatedInviteUrl, setGeneratedInviteUrl] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);

  const { data: rolesData } = useQuery<{
    success: boolean;
    data: Array<{ id: string; name: string; isActive?: boolean }>;
  }>({
    queryKey: ["roles"],
    queryFn: async () => {
      const res = await client.get("/crm/roles");
      return res.data;
    },
  });

  const { data: departmentsData } = useQuery<{
    success: boolean;
    data: Array<{ id: string; name: string }>;
  }>({
    queryKey: ["departments"],
    queryFn: async () => {
      try {
        const res = await client.get("/crm/departments");
        return res.data;
      } catch {
        return { success: true, data: [] };
      }
    },
  });

  const roleOptions = useMemo(() => {
    const list = rolesData?.data || [];
    if (list.length > 0) {
      return list
        .filter((r) => r.isActive !== false)
        .map((r) => ({
          label: r.name,
          value: r.name,
        }));
    }
    return [
      { label: "Developer", value: "Developer" },
      { label: "UI/UX Designer", value: "UI/UX Designer" },
      { label: "Digital Marketer", value: "Digital Marketer" },
      { label: "Sales Executive", value: "Sales Executive" },
      { label: "Accountant", value: "Accountant" },
      { label: "Manager", value: "MANAGER" },
      { label: "Admin", value: "ADMIN" },
      { label: "Viewer", value: "Viewer" },
    ];
  }, [rolesData]);

  const departmentOptions = useMemo(() => {
    const list = departmentsData?.data || [];
    return [
      { label: "No Department", value: "__none__" },
      ...list.map((d) => ({ label: d.name, value: d.id })),
    ];
  }, [departmentsData]);

  const form = useForm<EmployeeFormValues>({
    resolver: zodResolver(employeeSchema),
    mode: "onChange",
    defaultValues: {
      name: initialData?.name || "",
      email: initialData?.email || "",
      role: initialData?.role || "Developer",
      designation: initialData?.designation || "",
      departmentId: initialData?.departmentId || "__none__",
      dataScope: initialData?.dataScope || "OWN",
      status: initialData?.status || "ACTIVE",
    },
  });

  const { isDirty, resetDirty } = useDirtyForm(form, form.formState.defaultValues);

  const createMutation = useMutation({
    mutationFn: (values: EmployeeFormValues) =>
      createEmployee({
        name: values.name,
        email: values.email,
        role: values.role,
        designation: values.designation || undefined,
        departmentId:
          values.departmentId && values.departmentId !== "__none__"
            ? values.departmentId
            : undefined,
        dataScope: values.dataScope,
      }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["employees"] });
      queryClient.invalidateQueries({ queryKey: ["employee-invitations"] });
      toast.success("Invitation created and sent!");
      if (data?.inviteUrl) {
        setGeneratedInviteUrl(data.inviteUrl);
      } else {
        resetDirty(form.getValues());
        onSuccess?.();
      }
    },
    onError: (error: Error) => {
      toast.error(error.message || "Failed to send invitation");
    },
  });

  const updateMutation = useMutation({
    mutationFn: (data: EmployeeFormValues) =>
      updateEmployee(initialData?.id as string, {
        name: data.name,
        email: data.email,
        role: data.role,
        status: data.status,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["employees"] });
      toast.success("Employee updated successfully");
      resetDirty(form.getValues());
      onSuccess?.();
    },
    onError: (error: Error) => {
      toast.error(error.message || "Failed to update employee");
    },
  });

  useEffect(() => {
    if (initialData) {
      form.reset({
        name: initialData.name || "",
        email: initialData.email || "",
        role: initialData.role || "Developer",
        designation: initialData.designation || "",
        departmentId: initialData.departmentId || "__none__",
        dataScope: initialData.dataScope || "OWN",
        status: initialData.status || "ACTIVE",
      });
    }
  }, [initialData, form]);

  const onSubmit: SubmitHandler<EmployeeFormValues> = async (data) => {
    if (isEditing) {
      updateMutation.mutate(data);
    } else {
      createMutation.mutate(data);
    }
  };

  const handleCopyInviteUrl = async () => {
    if (!generatedInviteUrl) return;
    try {
      await navigator.clipboard.writeText(generatedInviteUrl);
      setCopiedLink(true);
      toast.success("Invitation link copied to clipboard");
      setTimeout(() => setCopiedLink(false), 2000);
    } catch {
      toast.error("Unable to copy link");
    }
  };

  const { data: workspace } = useWorkspace();
  const { user } = useAuth();
  const companyName = workspace?.name || user?.companyName || "Organization Workspace";
  const companyLogo = workspace?.logo ?? user?.companyLogo;
  const isPending = createMutation.isPending || updateMutation.isPending;

  if (generatedInviteUrl) {
    return (
      <div className="space-y-5 py-2">
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 space-y-2">
          <p className="text-sm font-semibold text-foreground flex items-center gap-2">
            <Link2 className="h-4 w-4 text-emerald-600" />
            Invitation Ready to Share
          </p>
          <p className="text-xs text-muted-foreground leading-relaxed">
            An email invitation has been queued. You can also share this single-use Google sign-in link directly with the employee:
          </p>
        </div>

        <div className="flex items-center gap-2">
          <input
            type="text"
            readOnly
            value={generatedInviteUrl}
            className="flex-1 h-10 px-3 rounded-lg border border-border bg-muted/40 text-xs font-mono text-foreground"
          />
          <Button type="button" variant="outline" onClick={handleCopyInviteUrl} className="shrink-0 gap-1.5">
            {copiedLink ? <Check className="h-4 w-4 text-emerald-600" /> : <Copy className="h-4 w-4" />}
            {copiedLink ? "Copied" : "Copy Link"}
          </Button>
        </div>

        <div className="flex justify-end pt-2 border-t border-border">
          <Button
            type="button"
            onClick={() => {
              setGeneratedInviteUrl(null);
              resetDirty(form.getValues());
              onSuccess?.();
            }}
          >
            Done
          </Button>
        </div>
      </div>
    );
  }

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-5">
        <div className="flex items-center gap-2.5 px-3 py-2 rounded-xl bg-muted/40 border border-border/50 text-xs text-muted-foreground">
          <div className="w-5 h-5 rounded-md overflow-hidden bg-primary/10 flex items-center justify-center shrink-0">
            {companyLogo ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={companyLogo} alt={companyName} className="w-full h-full object-cover" />
            ) : (
              <Building2 className="w-3 h-3 text-primary" />
            )}
          </div>
          <span className="truncate">
            Company Workspace: <strong className="text-foreground">{companyName}</strong>
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <FormInput name="name" label="Employee Name" placeholder="e.g. Priya Sharma" />
          <FormInput
            name="email"
            label="Verified Google Email"
            placeholder="employee@company.com"
          />
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <FormSelect
            name="role"
            label="Assigned Role"
            placeholder="Select role"
            options={roleOptions}
          />
          <FormInput
            name="designation"
            label="Job Designation"
            placeholder="e.g. Senior Developer"
          />
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <FormSelect
            name="departmentId"
            label="Department"
            placeholder="Select department"
            options={departmentOptions}
          />
          <FormSelect
            name="dataScope"
            label="Data Access Scope"
            placeholder="Select scope"
            options={DATA_SCOPE_OPTIONS}
          />
        </div>

        {isEditing && (
          <FormSelect
            name="status"
            label="Account Status"
            placeholder="Select status"
            options={[
              { label: "Active", value: "ACTIVE" },
              { label: "Inactive", value: "INACTIVE" },
              { label: "Suspended", value: "SUSPENDED" },
            ]}
          />
        )}

        <div className="flex justify-end gap-3 pt-4 border-t border-border">
          <Button type="button" variant="outline" onClick={onCancel} disabled={isPending}>
            <AppIcon name="close" size={15} className="mr-1.5" />
            Cancel
          </Button>
          <FormSubmitButton
            isDirty={isDirty}
            isPending={isPending}
            loadingText={isEditing ? "Updating..." : "Sending Invite..."}
          >
            {isEditing ? "Update Employee" : "Send Google Invitation"}
          </FormSubmitButton>
        </div>
      </form>
    </Form>
  );
};
